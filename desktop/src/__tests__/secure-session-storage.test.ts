import { describe, expect, it, vi } from 'vitest';
import {
  PENDING_SECRET_DELETIONS_KEY,
  SecretDeletionOutbox,
} from '../secure-session-storage';
import { SessionNetworkError } from '../session-errors';

function createOutbox(raw: string) {
  const storage = {
    getItem: vi.fn(() => raw),
    setItem: vi.fn(),
    removeItem: vi.fn(),
  };
  const deleteSecret = vi.fn(async () => undefined);
  const referencedKeys = vi.fn(() => new Set<string>());
  const outbox = new SecretDeletionOutbox({ storage, deleteSecret, referencedKeys });
  return { outbox, storage, deleteSecret, referencedKeys };
}

describe('SecretDeletionOutbox malformed records', () => {
  it('rejects queue without overwriting a malformed record', async () => {
    const raw = '{invalid-json';
    const { outbox, storage, deleteSecret } = createOutbox(raw);

    await expect(outbox.queue(['new-generation'])).rejects.toBeInstanceOf(SessionNetworkError);
    await expect(outbox.queue(['new-generation'])).rejects.toThrow(/malformed.*outbox/i);

    expect(storage.getItem).toHaveBeenCalledWith(PENDING_SECRET_DELETIONS_KEY);
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.removeItem).not.toHaveBeenCalled();
    expect(deleteSecret).not.toHaveBeenCalled();
  });

  it('rejects flush without removing a malformed record', async () => {
    const raw = '{invalid-json';
    const { outbox, storage, deleteSecret, referencedKeys } = createOutbox(raw);

    await expect(outbox.flush()).rejects.toBeInstanceOf(SessionNetworkError);
    await expect(outbox.flush()).rejects.toThrow(/malformed.*outbox/i);

    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.removeItem).not.toHaveBeenCalled();
    expect(referencedKeys).not.toHaveBeenCalled();
    expect(deleteSecret).not.toHaveBeenCalled();
  });
});
