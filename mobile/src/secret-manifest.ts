import * as Keychain from 'react-native-keychain';
import { deleteSecret } from './secure-store';

const SERVICE = 'org.mutantcat.newapiapp.session';

/** Reserved Keychain entry that survives app-data deletion on iOS. */
export const SECRET_MANIFEST_SERVICE = `${SERVICE}-manifest`;
export const SECRET_MANIFEST_KEY = 'known-secret-keys';

function normalizedKeys(keys: Iterable<string>): string[] {
  return [...new Set([...keys].filter((key) => key.length > 0))].sort();
}

async function readManifestKeys(): Promise<Set<string>> {
  const result = await Keychain.getGenericPassword({ service: SECRET_MANIFEST_SERVICE });
  if (!result) {
    return new Set();
  }
  try {
    const parsed = JSON.parse(result.password) as unknown;
    if (
      !Array.isArray(parsed) ||
      parsed.some((key) => typeof key !== 'string' || key.length === 0)
    ) {
      throw new Error('invalid manifest shape');
    }
    return new Set(normalizedKeys(parsed));
  } catch {
    throw new Error('Unable to parse the known secret-key manifest');
  }
}

async function writeManifestKeys(keys: Iterable<string>): Promise<void> {
  const result = await Keychain.setGenericPassword(
    SECRET_MANIFEST_KEY,
    JSON.stringify(normalizedKeys(keys)),
    { service: SECRET_MANIFEST_SERVICE },
  );
  if (result === false) {
    throw new Error('Unable to persist the known secret-key manifest');
  }
}

/** The manifest contains secret names only, never credential material. */
export async function addKnownSecretKey(key: string): Promise<void> {
  if (!key) {
    throw new Error('Cannot record an empty secret key');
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
 * Reconciles the Keychain-only manifest after authoritative metadata has been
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
