import * as Keychain from 'react-native-keychain';
import { deleteSecret, readSecret, writeSecret } from '../secure-store';

jest.mock('react-native-keychain', () => ({
  getGenericPassword: jest.fn(),
  setGenericPassword: jest.fn(),
  resetGenericPassword: jest.fn(),
}));

const SERVICE = 'org.mutantcat.newapiapp.session';
const ACCOUNT_ID = 'https://a.example|7';
const OTHER_ACCOUNT_ID = 'https://b.example|8';
const ACCOUNT_SERVICE = `${SERVICE}.${encodeURIComponent(ACCOUNT_ID)}`;
const OTHER_ACCOUNT_SERVICE = `${SERVICE}.${encodeURIComponent(OTHER_ACCOUNT_ID)}`;
const ACCOUNTS = [
  { key: ACCOUNT_ID, service: ACCOUNT_SERVICE },
  { key: OTHER_ACCOUNT_ID, service: OTHER_ACCOUNT_SERVICE },
];

beforeEach(() => {
  jest.resetAllMocks();
});

test.each(ACCOUNTS)('reads a secret using only the service for $key', async ({ key, service }) => {
  jest.mocked(Keychain.getGenericPassword).mockResolvedValue({
    username: 'session',
    password: 'secret',
    service,
    storage: 'keychain',
  });

  await expect(readSecret(key)).resolves.toBe('secret');
  expect(Keychain.getGenericPassword).toHaveBeenCalledWith({ service });
});

test('returns null when Keychain has no generic password', async () => {
  jest.mocked(Keychain.getGenericPassword).mockResolvedValue(false);

  await expect(readSecret(ACCOUNT_ID)).resolves.toBeNull();
});

test.each(ACCOUNTS)('writes a secret using only the service for $key', async ({ key, service }) => {
  jest.mocked(Keychain.setGenericPassword).mockResolvedValue({
    service,
    storage: 'keychain',
  });

  await writeSecret(key, 'secret');

  expect(Keychain.setGenericPassword).toHaveBeenCalledWith('session', 'secret', { service });
});

test('throws when Keychain reports a false write result', async () => {
  jest.mocked(Keychain.setGenericPassword).mockResolvedValue(false);

  await expect(writeSecret(ACCOUNT_ID, 'secret')).rejects.toThrow(/secure storage/i);
});

test('derives distinct services for different account keys', async () => {
  await writeSecret(ACCOUNT_ID, 'first-secret');
  await writeSecret(OTHER_ACCOUNT_ID, 'second-secret');

  const services = jest
    .mocked(Keychain.setGenericPassword)
    .mock.calls.map(([, , options]) => options?.service);

  expect(services).toEqual([ACCOUNT_SERVICE, OTHER_ACCOUNT_SERVICE]);
  expect(services[0]).not.toBe(services[1]);
});

test.each(ACCOUNTS)('deletes a secret using only the service for $key', async ({ key, service }) => {
  jest.mocked(Keychain.resetGenericPassword).mockResolvedValue(true);

  await deleteSecret(key);

  expect(Keychain.resetGenericPassword).toHaveBeenCalledWith({ service });
});

test('keeps deletion idempotent when Keychain reports a false reset result', async () => {
  jest.mocked(Keychain.resetGenericPassword).mockResolvedValue(false);

  await expect(deleteSecret(ACCOUNT_ID)).resolves.toBeUndefined();
});
