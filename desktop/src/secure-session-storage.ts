import { SessionNetworkError } from './session-errors';

export type SecureStorageMigrationStatus = {
  secureWriteFailed: boolean;
  cleanupPending: boolean;
  /** At least one account is usable only in the window holding its memory session. */
  memorySessionActive?: boolean;
};

export type SecretReference = {
  secret_key?: string;
};

export const PENDING_SECRET_DELETIONS_KEY = 'newapi.pending-secret-deletions.v1';
export const PLAINTEXT_PERSISTENCE_BLOCKED_KEY = 'newapi.plaintext-persistence-blocked.v1';
export const MEMORY_SESSION_ACCOUNTS_KEY = 'newapi.memory-session-accounts.v1';
export const SECURE_STORAGE_STATUS_EVENT = 'newapi-secure-storage-status';

export type SecureStorageStatusListener = (status: SecureStorageMigrationStatus) => void;

export type AccountsChangedEvent = {
  source: string;
  ignoreSelf?: boolean;
};

export function secretKeyOf(session: SecretReference, fallback: string): string {
  return session.secret_key ?? fallback;
}

/** Generate a UUIDv4 without relying on randomUUID, which older WebViews lack. */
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
    return '安全存储不可用，当前账号仅保存在内存中；关闭窗口后会丢失，请勿重复登录。';
  }
  if (status.secureWriteFailed) {
    return '安全存储不可用，旧数据已保留；下次启动将重试迁移与清理。';
  }
  if (status.cleanupPending) {
    return '安全存储已可用，但旧版明文数据清理未完成；下次启动将重试清理。';
  }
  return null;
}

function readAccountIdSet(raw: string | null, label: string): Set<string> {
  if (raw === null) return new Set();
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (
      !Array.isArray(parsed) ||
      parsed.some((key) => typeof key !== 'string' || key.length === 0)
    ) {
      throw new Error('invalid shape');
    }
    return new Set([...new Set(parsed)].sort());
  } catch {
    throw new SessionNetworkError(`Unable to parse ${label}; preserving fail-closed state`);
  }
}

/** Account ids only: this marker never contains credential material. */
export function readMemorySessionAccountIds(): Set<string> {
  if (typeof localStorage === 'undefined') {
    throw new SessionNetworkError('Local storage is unavailable for memory-session coordination');
  }
  return readAccountIdSet(localStorage.getItem(MEMORY_SESSION_ACCOUNTS_KEY), 'memory-session accounts');
}

function writeMemorySessionAccountIds(ids: Iterable<string>): void {
  if (typeof localStorage === 'undefined') {
    throw new SessionNetworkError('Local storage is unavailable for memory-session coordination');
  }
  localStorage.setItem(MEMORY_SESSION_ACCOUNTS_KEY, JSON.stringify([...new Set(ids)].sort()));
  notifySecureStorageStatus();
}

export function addMemorySessionAccount(accountId: string): void {
  if (!accountId) throw new SessionNetworkError('Cannot mark an empty memory-session account id');
  const ids = readMemorySessionAccountIds();
  if (ids.has(accountId)) return;
  ids.add(accountId);
  writeMemorySessionAccountIds(ids);
}

export function removeMemorySessionAccount(accountId: string): void {
  const ids = readMemorySessionAccountIds();
  if (!ids.delete(accountId)) return;
  writeMemorySessionAccountIds(ids);
}

export function currentSecureStorageStatus(): SecureStorageMigrationStatus {
  let memorySessionActive = true;
  try {
    memorySessionActive = readMemorySessionAccountIds().size > 0;
  } catch (error) {
    console.warn('Unable to read memory-session coordination state; failing closed', error);
  }
  let secureWriteFailed = memorySessionActive;
  try {
    if (typeof localStorage !== 'undefined' && localStorage.getItem(PLAINTEXT_PERSISTENCE_BLOCKED_KEY) === '1') {
      secureWriteFailed = true;
    }
  } catch (error) {
    console.warn('Unable to read secure-storage failure state; failing closed', error);
    secureWriteFailed = true;
  }
  return { secureWriteFailed, cleanupPending: false, memorySessionActive };
}

export function notifySecureStorageStatus(): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function' || typeof CustomEvent === 'undefined') {
    return;
  }
  window.dispatchEvent(new CustomEvent(SECURE_STORAGE_STATUS_EVENT, {
    detail: currentSecureStorageStatus(),
  }));
}

/** Storage events reach other windows; the custom event updates this window. */
export function subscribeSecureStorageStatus(listener: SecureStorageStatusListener): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key && event.key !== MEMORY_SESSION_ACCOUNTS_KEY && event.key !== PLAINTEXT_PERSISTENCE_BLOCKED_KEY) {
      return;
    }
    listener(currentSecureStorageStatus());
  };
  const onStatus = () => listener(currentSecureStorageStatus());
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('storage', onStorage);
    window.addEventListener(SECURE_STORAGE_STATUS_EVENT, onStatus);
  }
  return () => {
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener(SECURE_STORAGE_STATUS_EVENT, onStatus);
    }
  };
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
