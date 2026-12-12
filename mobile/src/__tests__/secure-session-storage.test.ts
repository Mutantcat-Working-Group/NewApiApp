import {
  PENDING_SECRET_DELETIONS_KEY,
  SecretDeletionOutbox,
} from '../secure-session-storage';
import { SessionNetworkError } from '../session-errors';

function createOutbox(raw: string) {
  const storage = {
    getItem: jest.fn(async () => raw),
    setItem: jest.fn(async () => undefined),
    removeItem: jest.fn(async () => undefined),
  };
  const deleteSecret = jest.fn(async () => undefined);
  const referencedKeys = jest.fn(async () => new Set<string>());
  const outbox = new SecretDeletionOutbox({ storage, deleteSecret, referencedKeys });
  return { outbox, storage, deleteSecret, referencedKeys };
}

describe('SecretDeletionOutbox malformed records', () => {
  it('rejects queue without overwriting a malformed record', async () => {
    const { outbox, storage, deleteSecret } = createOutbox('{invalid-json');

    await expect(outbox.queue(['new-generation'])).rejects.toBeInstanceOf(SessionNetworkError);
    await expect(outbox.queue(['new-generation'])).rejects.toThrow(/malformed.*outbox/i);

    expect(storage.getItem).toHaveBeenCalledWith(PENDING_SECRET_DELETIONS_KEY);
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.removeItem).not.toHaveBeenCalled();
    expect(deleteSecret).not.toHaveBeenCalled();
  });

  it('rejects flush without removing a malformed record', async () => {
    const { outbox, storage, deleteSecret, referencedKeys } = createOutbox('{invalid-json');

    await expect(outbox.flush()).rejects.toBeInstanceOf(SessionNetworkError);
    await expect(outbox.flush()).rejects.toThrow(/malformed.*outbox/i);

    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.removeItem).not.toHaveBeenCalled();
    expect(referencedKeys).not.toHaveBeenCalled();
    expect(deleteSecret).not.toHaveBeenCalled();
  });
});
