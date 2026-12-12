import * as Keychain from 'react-native-keychain';
import { deleteSecret, readSecret, writeSecret } from '../secure-store';

jest.mock('react-native-keychain', () => ({
  getGenericPassword: jest.fn(),
  setGenericPassword: jest.fn(),
  resetGenericPassword: jest.fn(),
}));

const SERVICE = 'org.mutantcat.newapiapp.session';

beforeEach(() => {
  jest.clearAllMocks();
});

test('reads a generic password with the session service and account username', async () => {
  jest.mocked(Keychain.getGenericPassword).mockResolvedValue({
    username: ACCOUNT_ID,
    password: 'secret',
    service: SERVICE,
    storage: 'keychain',
  });

  await expect(readSecret(ACCOUNT_ID)).resolves.toBe('secret');
  expect(Keychain.getGenericPassword).toHaveBeenCalledWith({
    service: SERVICE,
    username: ACCOUNT_ID,
  });
});

test('returns null when Keychain has no generic password', async () => {
  jest.mocked(Keychain.getGenericPassword).mockResolvedValue(false);

  await expect(readSecret(ACCOUNT_ID)).resolves.toBeNull();
});

test('writes the account id as username and secret as password', async () => {
  jest.mocked(Keychain.setGenericPassword).mockResolvedValue({
    service: SERVICE,
    storage: 'keychain',
  });

  await writeSecret(ACCOUNT_ID, 'secret');

  expect(Keychain.setGenericPassword).toHaveBeenCalledWith(ACCOUNT_ID, 'secret', {
    service: SERVICE,
  });
});

test('resets only the matching service and username', async () => {
  jest.mocked(Keychain.resetGenericPassword).mockResolvedValue(true);

  await deleteSecret(ACCOUNT_ID);

  expect(Keychain.resetGenericPassword).toHaveBeenCalledWith({
    service: SERVICE,
    username: ACCOUNT_ID,
  });
});

const ACCOUNT_ID = 'https://a.example|7';
