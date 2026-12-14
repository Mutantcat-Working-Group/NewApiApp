import {
  CHANNEL_TYPES,
  CHANNEL_TYPE_OPTIONS,
  channelTypeLabel,
  parseChannelType,
} from '../src/channel-types';

test('常见渠道类型都有可读标签', () => {
  expect(channelTypeLabel(1)).toBe('OpenAI');
  expect(channelTypeLabel(14)).toBe('Anthropic');
  expect(channelTypeLabel(41)).toBe('Vertex AI');
  expect(channelTypeLabel(48)).toBe('xAI');
  expect(channelTypeLabel(58)).toBe('Advanced Custom');
  expect(channelTypeLabel(60)).toBe('New API');
  expect(channelTypeLabel(63)).toBe('SGLang');
});

test('计划里列出的 22 个常用类型一个都不缺', () => {
  expect(Object.keys(CHANNEL_TYPES).map(Number).sort((a, b) => a - b)).toEqual([
    1, 3, 4, 8, 14, 17, 20, 24, 25, 33, 35, 40, 41, 42, 43, 45, 48, 58, 59,
    60, 62, 63,
  ]);
  expect(CHANNEL_TYPES[3]).toBe('Azure');
  expect(CHANNEL_TYPES[4]).toBe('Ollama');
  expect(CHANNEL_TYPES[17]).toBe('Ali');
  expect(CHANNEL_TYPES[24]).toBe('Gemini');
  expect(CHANNEL_TYPES[25]).toBe('Moonshot');
  expect(CHANNEL_TYPES[33]).toBe('AWS');
  expect(CHANNEL_TYPES[35]).toBe('MiniMax');
  expect(CHANNEL_TYPES[40]).toBe('SiliconFlow');
  expect(CHANNEL_TYPES[42]).toBe('Mistral');
  expect(CHANNEL_TYPES[43]).toBe('DeepSeek');
  expect(CHANNEL_TYPES[45]).toBe('VolcEngine');
  expect(CHANNEL_TYPES[59]).toBe('Sub2API');
  expect(CHANNEL_TYPES[62]).toBe('vLLM');
});

test('未知类型回落到「类型 N」，不抛错也不显示 undefined', () => {
  expect(channelTypeLabel(9999)).toBe('类型 9999');
  expect(channelTypeLabel(0)).toBe('类型 0');
  expect(channelTypeLabel(-1)).toBe('类型 -1');
});

test('选择器按编号升序给出常用类型', () => {
  expect(CHANNEL_TYPE_OPTIONS.map(option => option.type)).toEqual([
    1, 3, 4, 8, 14, 17, 20, 24, 25, 33, 35, 40, 41, 42, 43, 45, 48, 58, 59,
    60, 62, 63,
  ]);
  expect(CHANNEL_TYPE_OPTIONS[0]).toEqual({ type: 1, label: 'OpenAI' });
});

test.each(['1', ' 58 ', '97'])('接受自定义数字类型：%s', value => {
  expect(parseChannelType(value)).toBe(Number(value.trim()));
});

test.each(['', '  ', '0', '-1', '1.5', '1e3', '0x10', 'abc', '类型 1'])(
  '拒绝非正整数类型：%s',
  value => {
    expect(parseChannelType(value)).toBeNull();
  },
);
