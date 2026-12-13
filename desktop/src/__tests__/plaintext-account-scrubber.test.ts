import { describe, expect, it } from 'vitest';
import { scrubPlaintextAccountRecord } from '../plaintext-account-scrubber';

type TestSession = {
  baseUrl: string;
  user: { id: number };
};

function accountIdOf(session: TestSession): string {
  return `${session.baseUrl}|${session.user.id}`;
}

describe('plaintext account scrubbing', () => {
  it('removes multiple suffix matches and returns validated JSON without a trailing comma', () => {
    const keep: TestSession = { baseUrl: 'https://keep.example', user: { id: 1 } };
    const target: TestSession = { baseUrl: 'https://target.example', user: { id: 2 } };
    const targetId = accountIdOf(target);
    const raw = JSON.stringify({
      version: 2,
      activeAccountId: 'alias',
      accounts: { keep, target, alias: target },
      unrelated: { nested: [1, 'two', null], enabled: false },
    });

    const scrubbed = scrubPlaintextAccountRecord(raw, targetId, accountIdOf);

    const expected = {
      version: 2,
      activeAccountId: null,
      accounts: { keep },
      unrelated: { nested: [1, 'two', null], enabled: false },
    };
    expect(JSON.parse(scrubbed)).toEqual(expected);
    expect(scrubbed).toBe(JSON.stringify(expected));
  });
});
