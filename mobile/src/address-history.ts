import AsyncStorage from '@react-native-async-storage/async-storage';

const HISTORY_KEY = 'newapi.base-url-history.v1';
const HISTORY_LIMIT = 10;

let mutationQueue: Promise<void> = Promise.resolve();

function enqueueMutation(operation: () => Promise<void>): Promise<void> {
  const result = mutationQueue.then(operation);
  // Keep later mutations running even when the current storage operation fails.
  mutationQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

export function normalizeAddress(value: string): string {
  return value.trim().replace(/\/+$/, '');
}

function sanitizeAddresses(value: unknown): string[] {
  if (!Array.isArray(value)) return [];

  const addresses: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const address = normalizeAddress(item);
    if (!address || seen.has(address)) continue;
    seen.add(address);
    addresses.push(address);
    if (addresses.length === HISTORY_LIMIT) break;
  }
  return addresses;
}

export async function listAddresses(): Promise<string[]> {
  const raw = await AsyncStorage.getItem(HISTORY_KEY);
  if (raw === null) return [];

  try {
    return sanitizeAddresses(JSON.parse(raw) as unknown);
  } catch {
    return [];
  }
}

async function saveAddresses(addresses: string[]): Promise<void> {
  await AsyncStorage.setItem(
    HISTORY_KEY,
    JSON.stringify(addresses.slice(0, HISTORY_LIMIT)),
  );
}

export async function addAddress(value: string): Promise<void> {
  const address = normalizeAddress(value);
  if (!address) return;

  return enqueueMutation(async () => {
    const existing = await listAddresses();
    await saveAddresses([
      address,
      ...existing.filter(item => item !== address),
    ]);
  });
}

export async function removeAddress(value: string): Promise<void> {
  const address = normalizeAddress(value);
  if (!address) return;

  return enqueueMutation(async () => {
    const existing = await listAddresses();
    await saveAddresses(existing.filter(item => item !== address));
  });
}

export async function clearAddresses(): Promise<void> {
  return enqueueMutation(() => AsyncStorage.removeItem(HISTORY_KEY));
}
