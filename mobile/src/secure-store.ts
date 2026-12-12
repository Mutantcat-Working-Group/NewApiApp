import * as Keychain from 'react-native-keychain';

const SERVICE = 'org.mutantcat.newapiapp.session';

export async function readSecret(key: string): Promise<string | null> {
  const result = await Keychain.getGenericPassword({
    service: SERVICE,
    username: key,
  } as Parameters<typeof Keychain.getGenericPassword>[0]);
  return result ? result.password : null;
}

export async function writeSecret(key: string, value: string): Promise<void> {
  await Keychain.setGenericPassword(key, value, { service: SERVICE });
}

export async function deleteSecret(key: string): Promise<void> {
  await Keychain.resetGenericPassword({
    service: SERVICE,
    username: key,
  } as Parameters<typeof Keychain.resetGenericPassword>[0]);
}
