import * as Keychain from 'react-native-keychain';

const SERVICE = 'org.mutantcat.newapiapp.session';

// Generic-password reads and resets ignore username, so service isolates accounts.
const serviceFor = (key: string) => `${SERVICE}.${encodeURIComponent(key)}`;

export async function readSecret(key: string): Promise<string | null> {
  const result = await Keychain.getGenericPassword({ service: serviceFor(key) });
  return result ? result.password : null;
}

export async function writeSecret(key: string, value: string): Promise<void> {
  const result = await Keychain.setGenericPassword('session', value, { service: serviceFor(key) });
  if (result === false) {
    throw new Error('Unable to write the session to secure storage');
  }
}

export async function deleteSecret(key: string): Promise<void> {
  // Keychain returns false when no credential exists. Deletion is intentionally
  // idempotent so logout/removal can still complete after a partial prior write.
  await Keychain.resetGenericPassword({ service: serviceFor(key) });
}
