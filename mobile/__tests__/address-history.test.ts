import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  addAddress,
  clearAddresses,
  listAddresses,
  normalizeAddress,
  removeAddress,
} from '../src/address-history';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('../__tests__/async-storage-mock'),
);

const HISTORY_KEY = 'newapi.base-url-history.v1';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>(resolvePromise => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

beforeEach(async () => {
  jest.clearAllMocks();
  await AsyncStorage.clear();
});

test('normalizes addresses by trimming whitespace and trailing slashes', () => {
  expect(normalizeAddress('  https://relay.example///  ')).toBe(
    'https://relay.example',
  );
  expect(normalizeAddress('https://relay.example/api/')).toBe(
    'https://relay.example/api',
  );
  expect(normalizeAddress('   ')).toBe('');
});

test('returns an empty list when no history is stored', async () => {
  await expect(listAddresses()).resolves.toEqual([]);
});

test('does not store an empty address', async () => {
  await addAddress('   ');

  await expect(listAddresses()).resolves.toEqual([]);
  await expect(AsyncStorage.getItem(HISTORY_KEY)).resolves.toBeNull();
});

test('stores normalized addresses most-recent first and deduplicates them', async () => {
  await addAddress(' https://a.example/// ');
  await addAddress('https://b.example/');
  await addAddress('https://a.example');

  await expect(listAddresses()).resolves.toEqual([
    'https://a.example',
    'https://b.example',
  ]);
  await expect(AsyncStorage.getItem(HISTORY_KEY)).resolves.toBe(
    JSON.stringify(['https://a.example', 'https://b.example']),
  );
});

test('keeps only the ten most-recent addresses', async () => {
  for (let index = 1; index <= 12; index += 1) {
    await addAddress(`https://relay-${index}.example/`);
  }

  await expect(listAddresses()).resolves.toEqual(
    Array.from(
      { length: 10 },
      (_, index) => `https://relay-${12 - index}.example`,
    ),
  );
});

test('removes one normalized address and preserves the remaining order', async () => {
  await addAddress('https://a.example');
  await addAddress('https://b.example');
  await addAddress('https://c.example');

  await removeAddress(' https://a.example/ ');

  await expect(listAddresses()).resolves.toEqual([
    'https://c.example',
    'https://b.example',
  ]);
});

test('clears all address history', async () => {
  await addAddress('https://a.example');
  await addAddress('https://b.example');

  await clearAddresses();

  await expect(listAddresses()).resolves.toEqual([]);
  await expect(AsyncStorage.getItem(HISTORY_KEY)).resolves.toBeNull();
});

test('serializes concurrent deletes without losing either update', async () => {
  await AsyncStorage.setItem(
    HISTORY_KEY,
    JSON.stringify([
      'https://a.example',
      'https://b.example',
      'https://c.example',
    ]),
  );

  await Promise.all([
    removeAddress(' https://a.example/ '),
    removeAddress('https://b.example'),
  ]);

  await expect(listAddresses()).resolves.toEqual(['https://c.example']);
});

test('does not resurrect cleared entries when a delete overlaps clear', async () => {
  await AsyncStorage.setItem(
    HISTORY_KEY,
    JSON.stringify(['https://a.example', 'https://b.example']),
  );
  const clearGate = deferred();
  const removeItem = jest.mocked(AsyncStorage.removeItem);
  const originalRemoveItem = removeItem.getMockImplementation();
  if (!originalRemoveItem) {
    throw new Error(
      'AsyncStorage removeItem mock is missing its implementation',
    );
  }
  removeItem.mockImplementationOnce(async key => {
    await clearGate.promise;
    await originalRemoveItem(key);
  });

  const clearing = clearAddresses();
  const deleting = removeAddress('https://a.example');
  clearGate.resolve();

  await Promise.all([clearing, deleting]);

  await expect(listAddresses()).resolves.toEqual([]);
});

test.each(['{invalid-json', '{}', 'null', '"https://a.example"'])(
  'returns an empty list for malformed or non-array storage: %s',
  async raw => {
    await AsyncStorage.setItem(HISTORY_KEY, raw);

    await expect(listAddresses()).resolves.toEqual([]);
  },
);

test('filters invalid entries and normalizes valid stored addresses', async () => {
  await AsyncStorage.setItem(
    HISTORY_KEY,
    JSON.stringify([
      ' https://a.example/// ',
      null,
      42,
      'https://a.example/',
      '',
      'https://b.example',
    ]),
  );

  await expect(listAddresses()).resolves.toEqual([
    'https://a.example',
    'https://b.example',
  ]);
});
