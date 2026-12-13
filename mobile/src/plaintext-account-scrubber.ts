function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Removes every account entry with the given canonical identity. Unrelated
 * values are preserved semantically through a validated JSON rewrite.
 */
export function scrubPlaintextAccountRecord<T>(
  raw: string,
  accountId: string,
  accountIdOf: (session: T) => string,
): string {
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed) || !isRecord(parsed.accounts)) {
    throw new Error('Invalid plaintext account store');
  }
  const store = parsed as Record<string, unknown> & { accounts: Record<string, T> };
  const removedKeys = new Set<string>();
  for (const [key, session] of Object.entries(store.accounts)) {
    if (accountIdOf(session) !== accountId) continue;
    delete store.accounts[key];
    removedKeys.add(key);
  }
  if (removedKeys.size === 0) return raw;

  if (
    typeof store.activeAccountId === 'string' &&
    (removedKeys.has(store.activeAccountId) || store.activeAccountId === accountId)
  ) {
    store.activeAccountId = null;
  }

  const serialized = JSON.stringify(store);
  const validated: unknown = JSON.parse(serialized);
  if (
    !isRecord(validated) ||
    !isRecord(validated.accounts) ||
    Object.values(validated.accounts).some((session) => accountIdOf(session as T) === accountId)
  ) {
    throw new Error('Invalid scrubbed plaintext account store');
  }
  return serialized;
}
