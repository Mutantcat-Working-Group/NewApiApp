import { invoke } from '@tauri-apps/api/core';
import { beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { deleteSecret, readSecret, writeSecret } from '../secure-store';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const invokeMock = vi.mocked(invoke);

beforeEach(() => {
  invokeMock.mockReset();
});

describe('secure-store adapter', () => {
  it('reads a secret through secure_get and preserves a missing entry', async () => {
    invokeMock.mockResolvedValueOnce('secret-value').mockResolvedValueOnce(null);

    await expect(readSecret('account-key')).resolves.toBe('secret-value');
    await expect(readSecret('missing-key')).resolves.toBeNull();

    expect(invokeMock).toHaveBeenNthCalledWith(1, 'secure_get', { key: 'account-key' });
    expect(invokeMock).toHaveBeenNthCalledWith(2, 'secure_get', { key: 'missing-key' });
    expectTypeOf<ReturnType<typeof readSecret>>().toEqualTypeOf<Promise<string | null>>();
  });

  it('writes a secret through secure_set with key and value arguments', async () => {
    invokeMock.mockResolvedValueOnce(undefined);

    await expect(writeSecret('account-key', 'secret-value')).resolves.toBeUndefined();

    expect(invokeMock).toHaveBeenCalledWith('secure_set', {
      key: 'account-key',
      value: 'secret-value',
    });
    expectTypeOf<ReturnType<typeof writeSecret>>().toEqualTypeOf<Promise<void>>();
  });

  it('deletes a secret through secure_delete with only the key argument', async () => {
    invokeMock.mockResolvedValueOnce(undefined);

    await expect(deleteSecret('account-key')).resolves.toBeUndefined();

    expect(invokeMock).toHaveBeenCalledWith('secure_delete', { key: 'account-key' });
    expectTypeOf<ReturnType<typeof deleteSecret>>().toEqualTypeOf<Promise<void>>();
  });
});
