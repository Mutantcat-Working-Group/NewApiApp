jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn(),
    setItem: jest.fn(),
    removeItem: jest.fn(),
  },
}));

import { accountIdOf, isSameAccount } from '../api';

const session = (baseUrl: string, id: number, username: string) => ({
  baseUrl,
  access_token: 'token',
  access_expires_at: 1,
  user: { id, username } as any,
});

test('account identity includes the site', () => {
  expect(isSameAccount(session('https://a.example', 1, 'alice'), session('https://b.example', 1, 'alice'))).toBe(false);
  expect(accountIdOf(session('https://a.example///', 1, 'alice'))).toBe('https://a.example|1');
});
