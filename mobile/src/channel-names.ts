import { cacheKey } from './cache';
import type { Channel } from './types';

/** 渠道名缓存与日志缓存分开存，避免 429 铺底逻辑把两者混在一起。 */
export const CHANNEL_NAMES_CACHE_NAME = 'channels:names';
/** 日志页只为管理员拉一次第 1 页渠道名，最多 100 条，绝不翻页。 */
export const CHANNEL_NAMES_PAGE_SIZE = 100;

export type ChannelNameEntry = {
  id: number;
  name: string;
};

export type ChannelNameMap = Record<number, string>;

export function channelNamesCacheKey(accountId: string): string {
  return cacheKey(accountId, CHANNEL_NAMES_CACHE_NAME);
}

function validChannelId(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function normalizedName(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * 只投影 id/name 两个字段：渠道接口可能带回明文 key，但名称缓存里绝不能有。
 */
export function toChannelNameEntries(
  channels: readonly Channel[],
): ChannelNameEntry[] {
  const entries: ChannelNameEntry[] = [];
  for (const channel of channels) {
    const id = channel?.id;
    const name = normalizedName(channel?.name);
    if (validChannelId(id) && name) {
      entries.push({ id, name });
    }
  }
  return entries;
}

function entriesOf(raw: unknown): unknown[] {
  if (Array.isArray(raw)) {
    return raw;
  }
  if (!raw || typeof raw !== 'object') {
    return [];
  }
  const record = raw as Record<string, unknown>;
  if (Array.isArray(record.items)) {
    return record.items;
  }
  if (Array.isArray(record.channels)) {
    return record.channels;
  }
  // 兼容旧的 { "12": "生产" } 映射写法；每个值仍然按 id/name 白名单过滤。
  return Object.entries(record)
    .filter(
      ([key, value]) => /^\d+$/.test(key) && typeof value === 'string',
    )
    .map(([key, value]) => ({ id: Number(key), name: value }));
}

/** 读缓存时再投影一次：旧缓存里混进 key 等字段也不会进入界面。 */
export function channelNameEntriesFromCache(raw: unknown): ChannelNameEntry[] {
  const entries: ChannelNameEntry[] = [];
  for (const item of entriesOf(raw)) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const record = item as Record<string, unknown>;
    const id = record.id;
    const name = normalizedName(record.name);
    if (validChannelId(id) && name) {
      entries.push({ id, name });
    }
  }
  return entries;
}

export function toChannelNameMap(
  entries: readonly ChannelNameEntry[],
): ChannelNameMap {
  const map: ChannelNameMap = {};
  for (const entry of entries) {
    map[entry.id] = entry.name;
  }
  return map;
}
