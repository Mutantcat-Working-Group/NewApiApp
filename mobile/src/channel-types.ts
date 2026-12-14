/**
 * new-api 的渠道类型编号。
 *
 * 只收常用类型：完整列表由服务端维护，移动端不必跟着每次发版重抄一遍；
 * 编号不在表里时回落到「类型 N」，用户仍然能看懂自己配的是什么。
 */
export const CHANNEL_TYPES: Record<number, string> = {
  1: 'OpenAI',
  3: 'Azure',
  4: 'Ollama',
  8: 'Custom',
  14: 'Anthropic',
  17: 'Ali',
  20: 'OpenRouter',
  24: 'Gemini',
  25: 'Moonshot',
  33: 'AWS',
  35: 'MiniMax',
  40: 'SiliconFlow',
  41: 'Vertex AI',
  42: 'Mistral',
  43: 'DeepSeek',
  45: 'VolcEngine',
  48: 'xAI',
  58: 'Advanced Custom',
  59: 'Sub2API',
  60: 'New API',
  62: 'vLLM',
  63: 'SGLang',
};

export type ChannelTypeOption = {
  type: number;
  label: string;
};

/** 类型选择器按编号升序：和 new-api 后台的下拉顺序一致，找起来有规律。 */
export const CHANNEL_TYPE_OPTIONS: ChannelTypeOption[] = Object.keys(
  CHANNEL_TYPES,
)
  .map(key => Number(key))
  .sort((left, right) => left - right)
  .map(type => ({ type, label: CHANNEL_TYPES[type] }));

/** 未知（或服务端新增的）类型不能显示成 undefined 或空白。 */
export function channelTypeLabel(type: number): string {
  return CHANNEL_TYPES[type] ?? `类型 ${type}`;
}

/** 服务端只认十进制正整数：''、'0'、'1.5'、'1e3' 都不算合法的类型编号。 */
const CHANNEL_TYPE_PATTERN = /^\d+$/;

/** 自定义类型输入：合法就返回编号，否则返回 null 交给调用方报错。 */
export function parseChannelType(value: string): number | null {
  const raw = value.trim();
  if (!CHANNEL_TYPE_PATTERN.test(raw)) {
    return null;
  }
  const type = Number(raw);
  if (!Number.isSafeInteger(type) || type <= 0) {
    return null;
  }
  return type;
}
