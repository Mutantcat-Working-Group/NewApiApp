import { deleteSecret, readSecret, writeSecret } from './secure-store';

/** Reserved keyring entry that survives app-data deletion. */
export const SECRET_MANIFEST_KEY = '__newapi_secret_manifest_v1__';

function normalizedKeys(keys: Iterable<string>): string[] {
  return [...new Set([...keys].filter((key) => key.length > 0))].sort();
}

async function readManifestKeys(): Promise<Set<string>> {
  const raw = await readSecret(SECRET_MANIFEST_KEY);
  if (raw === null) {
    return new Set();
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (
      !Array.isArray(parsed) ||
      parsed.some((key) => typeof key !== 'string' || key.length === 0)
    ) {
      throw new Error('invalid manifest shape');
    }
    return new Set(normalizedKeys(parsed));
  } catch {
    throw new Error('Unable to parse the secure-storage known secret-key manifest');
  }
}

async function writeManifestKeys(keys: Iterable<string>): Promise<void> {
  try {
    await writeSecret(SECRET_MANIFEST_KEY, JSON.stringify(normalizedKeys(keys)));
  } catch (error) {
    const detail = error instanceof Error ? `: ${error.message}` : '';
    throw new Error(`Unable to update the secure-storage known secret-key manifest${detail}`);
  }
}

/** The manifest contains secret names only, never credential material. */
export async function addKnownSecretKey(key: string): Promise<void> {
  if (!key) {
    throw new Error('Cannot record an empty secure-storage secret key');
  }
  const keys = await readManifestKeys();
  keys.add(key);
  await writeManifestKeys(keys);
}

export async function removeKnownSecretKey(key: string): Promise<void> {
  const keys = await readManifestKeys();
  if (!keys.delete(key)) {
    return;
  }
  await writeManifestKeys(keys);
}

/**
 * Reconciles the keyring-only manifest after authoritative metadata has been
 * validated. Orphans are deleted first; the final manifest is exactly the
 * referenced set, including legacy records that use their account id.
 */
export async function reconcileKnownSecretKeys(referencedKeys: Iterable<string>): Promise<void> {
  const referenced = new Set(normalizedKeys(referencedKeys));
  const known = await readManifestKeys();
  for (const key of known) {
    if (!referenced.has(key)) {
      await deleteSecret(key);
    }
  }
  await writeManifestKeys(referenced);
}
