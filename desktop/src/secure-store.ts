import { invoke } from '@tauri-apps/api/core';

export async function readSecret(key: string): Promise<string | null> {
  return invoke<string | null>('secure_get', { key });
}

export async function writeSecret(key: string, value: string): Promise<void> {
  await invoke('secure_set', { key, value });
}

export async function deleteSecret(key: string): Promise<void> {
  await invoke('secure_delete', { key });
}
