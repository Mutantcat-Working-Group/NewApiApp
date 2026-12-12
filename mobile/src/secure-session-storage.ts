import { SessionNetworkError } from './session-errors';

export type SecureStorageMigrationStatus = {
  secureWriteFailed: boolean;
  cleanupPending: boolean;
  /** At least one account is usable only in this process's memory. */
  memorySessionActive?: boolean;
};

export type SecretReference = {
  secret_key?: string;
};

export const PENDING_SECRET_DELETIONS_KEY = 'newapi.pending-secret-deletions.v1';

export function secretKeyOf(session: SecretReference, fallback: string): string {
  return session.secret_key ?? fallback;
}

/** Generate a UUIDv4 without relying on randomUUID, which older RN runtimes lack. */
export function createSecretKey(): string {
  const cryptoApi = (globalThis as { crypto?: Pick<Crypto, 'getRandomValues'> }).crypto;
  if (!cryptoApi?.getRandomValues) {
    throw new Error('Secure random generation is unavailable');
  }
  const bytes = new Uint8Array(16);
  cryptoApi.getRandomValues(bytes);
  bytes[6] = (bytes[6] % 16) + 64;
  bytes[8] = (bytes[8] % 64) + 128;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function secureStorageWarningText(status: SecureStorageMigrationStatus): string | null {
  if (status.memorySessionActive) {
    return '安全存储不可用，当前账号仅保存在内存中；关闭应用后会丢失，请勿重复登录。';
  }
  if (status.secureWriteFailed) {
    return '安全存储不可用，旧数据已保留；下次启动将重试迁移与清理。';
  }
  if (status.cleanupPending) {
    return '安全存储已可用，但旧版明文数据清理未完成；下次启动将重试清理。';
  }
  return null;
}

export type SecureStorageStatusListener = (status: SecureStorageMigrationStatus) => void;

const statusListeners = new Set<SecureStorageStatusListener>();
let currentStatus: SecureStorageMigrationStatus = {
  secureWriteFailed: false,
  cleanupPending: false,
  memorySessionActive: false,
};

export function getSecureStorageStatus(): SecureStorageMigrationStatus {
  return currentStatus;
}

export function subscribeSecureStorageStatus(listener: SecureStorageStatusListener): () => void {
  statusListeners.add(listener);
  return () => {
    statusListeners.delete(listener);
  };
}

export function publishSecureStorageStatus(status: SecureStorageMigrationStatus): void {
  currentStatus = status;
  for (const listener of statusListeners) {
    listener(status);
  }
}

type OutboxStorage = {
  getItem(key: string): string | null | Promise<string | null>;
  setItem(key: string, value: string): void | Promise<void>;
  removeItem(key: string): void | Promise<void>;
};

type SecretDeletionOutboxOptions = {
  storage: OutboxStorage;
  deleteSecret(key: string): Promise<void>;
  referencedKeys(): Promise<Set<string>> | Set<string>;
};

function readOutbox(raw: string | null): string[] {
  if (raw === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new SessionNetworkError(
      'Malformed session secret-deletion outbox; preserving the original record',
    );
  }
  if (
    !Array.isArray(parsed) ||
    parsed.some((key) => typeof key !== 'string' || key.length === 0)
  ) {
    throw new SessionNetworkError(
      'Malformed session secret-deletion outbox; preserving the original record',
    );
  }
  return [...new Set(parsed)];
}

/**
 * Persists only secure-storage key names, never credentials. Deletion is
 * idempotent, and referenced keys are excluded so a stale queue cannot erase a
 * currently active generation.
 */
export class SecretDeletionOutbox {
  private readonly storage: OutboxStorage;
  private readonly deleteSecret: (key: string) => Promise<void>;
  private readonly referencedKeys: () => Promise<Set<string>> | Set<string>;

  constructor(options: SecretDeletionOutboxOptions) {
    this.storage = options.storage;
    this.deleteSecret = options.deleteSecret;
    this.referencedKeys = options.referencedKeys;
  }

  async queue(keys: Iterable<string>): Promise<boolean> {
    const additions = [...new Set([...keys].filter((key) => key.length > 0))];
    if (additions.length === 0) return true;
    try {
      const existing = readOutbox(await this.storage.getItem(PENDING_SECRET_DELETIONS_KEY));
      await this.storage.setItem(
        PENDING_SECRET_DELETIONS_KEY,
        JSON.stringify([...new Set([...existing, ...additions])]),
      );
      return true;
    } catch (error) {
      if (error instanceof SessionNetworkError) {
        throw error;
      }
      console.warn('Unable to persist the pending secret-deletion outbox', error);
      return false;
    }
  }

  async flush(): Promise<void> {
    try {
      const raw = await this.storage.getItem(PENDING_SECRET_DELETIONS_KEY);
      if (raw === null) return;
      const keys = readOutbox(raw);
      if (keys.length === 0) {
        await this.storage.removeItem(PENDING_SECRET_DELETIONS_KEY);
        return;
      }
      let referenced: Set<string>;
      try {
        referenced = await this.referencedKeys();
      } catch (error) {
        console.warn('Unable to verify referenced secrets; keeping the deletion outbox', error);
        return;
      }
      const remaining: string[] = [];
      for (const key of keys) {
        if (referenced.has(key)) continue;
        try {
          await this.deleteSecret(key);
        } catch (error) {
          remaining.push(key);
          console.warn('Unable to delete a queued session secret; it will be retried', key, error);
        }
      }
      if (remaining.length > 0) {
        await this.storage.setItem(PENDING_SECRET_DELETIONS_KEY, JSON.stringify(remaining));
      } else {
        await this.storage.removeItem(PENDING_SECRET_DELETIONS_KEY);
      }
    } catch (error) {
      if (error instanceof SessionNetworkError) {
        throw error;
      }
      console.warn('Unable to flush the pending secret-deletion outbox', error);
    }
  }
}
