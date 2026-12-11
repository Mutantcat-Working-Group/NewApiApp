import { describe, expect, it } from 'vitest';
import { accountIdOf, isSameAccount } from '../api';

const session = (baseUrl: string, id: number, username: string) => ({
  baseUrl,
  access_token: 'token',
  access_expires_at: 1,
  user: { id, username } as any,
});

describe('account identity', () => {
  it('does not merge the same user id from different sites', () => {
    expect(isSameAccount(session('https://a.example', 1, 'alice'), session('https://b.example', 1, 'alice'))).toBe(false);
  });

  it('normalizes trailing slashes before comparing sites', () => {
    expect(accountIdOf(session('https://a.example///', 1, 'alice'))).toBe('https://a.example|1');
  });
});
