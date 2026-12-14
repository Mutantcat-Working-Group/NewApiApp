import React from 'react';
import { KeyboardAvoidingView, Modal, Text, TextInput } from 'react-native';
import ReactTestRenderer from 'react-test-renderer';
import ChannelFormModal from '../src/components/ChannelFormModal';
import type { ChannelFormValues } from '../src/components/ChannelFormModal';
import type { Channel } from '../src/types';

/**
 * 弹窗测试守住三件事：必填/整数/JSON 的校验，payload 的形状（编辑不带只读字段、
 * 空 key 不回传），以及同步闩挡下的双击提交。
 */

function channel(overrides: Partial<Channel> = {}): Channel {
  return {
    id: 8,
    type: 1,
    status: 1,
    name: '生产渠道',
    key: 'sk-channel-secret-abcdef',
    base_url: 'https://channel.example',
    models: 'gpt-4o',
    group: 'vip',
    weight: 10,
    priority: 5,
    balance: 12.5,
    used_quota: 100,
    response_time: 200,
    test_time: 300,
    created_time: 400,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type RenderOptions = {
  mode?: 'create' | 'edit';
  initial?: Channel;
  defaultGroup?: string;
  onSubmit?: (values: ChannelFormValues) => Promise<void>;
  onClose?: () => void;
};

function render({
  mode = 'create',
  initial,
  defaultGroup = 'default',
  onSubmit = async () => undefined,
  onClose = () => undefined,
}: RenderOptions = {}) {
  const submit = jest.fn(onSubmit);
  const close = jest.fn(onClose);
  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  ReactTestRenderer.act(() => {
    tree = ReactTestRenderer.create(
      <ChannelFormModal
        mode={mode}
        channel={initial}
        defaultGroup={defaultGroup}
        onClose={close}
        onSubmit={submit}
      />,
    );
  });
  return { tree: tree!, submit, close };
}

function type(
  tree: ReactTestRenderer.ReactTestRenderer,
  testID: string,
  value: string,
): void {
  ReactTestRenderer.act(() => {
    tree.root.findByProps({ testID }).props.onChangeText(value);
  });
}

async function submitForm(
  tree: ReactTestRenderer.ReactTestRenderer,
): Promise<void> {
  await ReactTestRenderer.act(async () => {
    tree.root.findByProps({ testID: 'channel-form-submit' }).props.onPress();
  });
}

function textsOf(tree: ReactTestRenderer.ReactTestRenderer): string[] {
  return tree.root
    .findAllByType(Text)
    .map(node => [node.props.children].flat(Infinity).join(''));
}

async function fillRequired(
  tree: ReactTestRenderer.ReactTestRenderer,
): Promise<void> {
  type(tree, 'channel-form-name', '新渠道');
  type(tree, 'channel-form-key', 'sk-new-key');
  type(tree, 'channel-form-models', 'gpt-4o,gpt-4o-mini');
}

test('创建模式提交固定字段，选中的类型和默认分组都在 payload 里', async () => {
  const { tree, submit: onSubmit } = render({ defaultGroup: 'vip' });
  await fillRequired(tree);
  await submitForm(tree);

  expect(onSubmit).toHaveBeenCalledTimes(1);
  expect(onSubmit).toHaveBeenCalledWith({
    type: 1,
    name: '新渠道',
    key: 'sk-new-key',
    models: 'gpt-4o,gpt-4o-mini',
    group: 'vip',
    base_url: null,
    model_mapping: null,
    priority: null,
    weight: null,
    test_model: null,
    auto_ban: 1,
    remark: null,
    setting: null,
    param_override: null,
    header_override: null,
    settings: null,
  });
});

test('切换常用类型或手填数字都改得到类型', async () => {
  const { tree, submit: onSubmit } = render();
  await fillRequired(tree);

  ReactTestRenderer.act(() => {
    tree.root.findByProps({ testID: 'channel-form-type-24' }).props.onPress();
  });
  expect(
    tree.root.findByProps({ testID: 'channel-form-type' }).props.value,
  ).toBe('24');
  await submitForm(tree);
  expect(onSubmit.mock.calls[0][0].type).toBe(24);

  const second = render();
  await fillRequired(second.tree);
  type(second.tree, 'channel-form-type', '97');
  await submitForm(second.tree);
  expect(second.submit.mock.calls[0][0].type).toBe(97);
});

test('全部字段填好后按原样进 payload，JSON 仍是原始字符串', async () => {
  const { tree, submit: onSubmit } = render();
  await fillRequired(tree);
  type(tree, 'channel-form-base-url', 'https://upstream.example/v1');
  type(tree, 'channel-form-group', 'default');
  type(tree, 'channel-form-model-mapping', '{"gpt-4o":"gpt-4o-mini"}');
  type(tree, 'channel-form-priority', '7');
  type(tree, 'channel-form-weight', '3');
  type(tree, 'channel-form-test-model', 'gpt-4o-mini');
  type(tree, 'channel-form-auto-ban', '0');
  type(tree, 'channel-form-remark', '备注');
  type(tree, 'channel-form-setting', '{"timeout":30}');
  type(tree, 'channel-form-param-override', '{"temperature":0.5}');
  type(tree, 'channel-form-header-override', '{"X-Test":"1"}');
  type(tree, 'channel-form-settings', '{"force_format":true}');
  await submitForm(tree);

  expect(onSubmit).toHaveBeenCalledWith({
    type: 1,
    name: '新渠道',
    key: 'sk-new-key',
    models: 'gpt-4o,gpt-4o-mini',
    group: 'default',
    base_url: 'https://upstream.example/v1',
    model_mapping: '{"gpt-4o":"gpt-4o-mini"}',
    priority: 7,
    weight: 3,
    test_model: 'gpt-4o-mini',
    auto_ban: 0,
    remark: '备注',
    setting: '{"timeout":30}',
    param_override: '{"temperature":0.5}',
    header_override: '{"X-Test":"1"}',
    settings: '{"force_format":true}',
  });
});

test('编辑模式带出原值，且只回传可写字段（不含状态/余额/时序）', async () => {
  const initial = channel({
    model_mapping: '{"gpt-4o":"gpt-4o-mini"}',
    test_model: 'gpt-4o-mini',
    auto_ban: 0,
    remark: '原备注',
    setting: '{"timeout":30}',
    param_override: '{}',
    header_override: '{}',
    settings: '{}',
  });
  const { tree, submit: onSubmit } = render({ mode: 'edit', initial });

  expect(
    tree.root.findByProps({ testID: 'channel-form-name' }).props.value,
  ).toBe('生产渠道');
  expect(tree.root.findByProps({ testID: 'channel-form-type' }).props.value).toBe(
    '1',
  );
  expect(tree.root.findByProps({ testID: 'channel-form-models' }).props.value).toBe(
    'gpt-4o',
  );
  // 编辑时密钥框永远是空的：服务端不回明文，留空就是保持原 key。
  expect(tree.root.findByProps({ testID: 'channel-form-key' }).props.value).toBe(
    '',
  );

  await submitForm(tree);

  const values = onSubmit.mock.calls[0][0] as ChannelFormValues;
  expect(values.name).toBe('生产渠道');
  expect(values).not.toHaveProperty('key');
  ['status', 'balance', 'used_quota', 'response_time', 'test_time', 'created_time', 'channel_info', 'id'].forEach(
    field => expect(values).not.toHaveProperty(field),
  );
});

test('编辑时新填的 key 会随 payload 一起提交', async () => {
  const { tree, submit: onSubmit } = render({
    mode: 'edit',
    initial: channel(),
  });
  type(tree, 'channel-form-key', ' sk-rotated ');
  await submitForm(tree);

  expect(onSubmit.mock.calls[0][0].key).toBe('sk-rotated');
});

test('编辑时清空可空字符串字段发空串：new-api 只认 "" 才会真的清掉', async () => {
  const initial = channel({
    base_url: 'https://channel.example',
    model_mapping: '{"gpt-4o":"gpt-4o-mini"}',
    test_model: 'gpt-4o-mini',
    remark: '原备注',
    setting: '{"timeout":30}',
    param_override: '{"temperature":0.5}',
    header_override: '{"X-Test":"1"}',
    settings: '{"force_format":true}',
  });
  const { tree, submit: onSubmit } = render({ mode: 'edit', initial });

  [
    'base-url',
    'model-mapping',
    'test-model',
    'remark',
    'setting',
    'param-override',
    'header-override',
  ].forEach(field => type(tree, `channel-form-${field}`, ''));
  await submitForm(tree);

  expect(onSubmit).toHaveBeenCalledTimes(1);
  const values = onSubmit.mock.calls[0][0] as ChannelFormValues;
  expect(values.base_url).toBe('');
  expect(values.model_mapping).toBe('');
  expect(values.test_model).toBe('');
  expect(values.remark).toBe('');
  expect(values.setting).toBe('');
  expect(values.param_override).toBe('');
  expect(values.header_override).toBe('');
  // 没动过的照常带出原值，别被“清空”逻辑顺手改掉。
  expect(values.settings).toBe('{"force_format":true}');
  expect(values.priority).toBe(5);
  expect(values.weight).toBe(10);
});

test('编辑时清空 settings 不会假装清掉：普通 string 清不动，就保持原值', async () => {
  const { tree, submit: onSubmit } = render({
    mode: 'edit',
    initial: channel({ settings: '{"force_format":true}' }),
  });
  type(tree, 'channel-form-settings', '');
  await submitForm(tree);

  expect(onSubmit.mock.calls[0][0].settings).toBe('{"force_format":true}');

  // 原值本来就没有时，发 null 也不会在服务端制造一次假的“清空成功”。
  const blank = render({ mode: 'edit', initial: channel() });
  type(blank.tree, 'channel-form-settings', '');
  await submitForm(blank.tree);
  expect(blank.submit.mock.calls[0][0].settings).toBeNull();
});

test('编辑时清空数字字段沿用原值；显式 0 仍然照发', async () => {
  const { tree, submit: onSubmit } = render({
    mode: 'edit',
    initial: channel({ priority: 5, weight: 0, auto_ban: 0 }),
  });
  ['priority', 'weight', 'auto-ban'].forEach(field =>
    type(tree, `channel-form-${field}`, ''),
  );
  await submitForm(tree);

  expect(onSubmit).toHaveBeenCalledTimes(1);
  const values = onSubmit.mock.calls[0][0] as ChannelFormValues;
  expect(values.priority).toBe(5);
  // 0 是有意义的取值，不是“空”。
  expect(values.weight).toBe(0);
  expect(values.auto_ban).toBe(0);

  const zeros = render({
    mode: 'edit',
    initial: channel({ priority: 5, weight: 8, auto_ban: 1 }),
  });
  type(zeros.tree, 'channel-form-priority', '0');
  type(zeros.tree, 'channel-form-weight', '0');
  type(zeros.tree, 'channel-form-auto-ban', '0');
  await submitForm(zeros.tree);
  expect(zeros.submit.mock.calls[0][0]).toMatchObject({
    priority: 0,
    weight: 0,
    auto_ban: 0,
  });
});

test.each([
  ['edit' as const, channel()],
  ['create' as const, undefined],
])('%s 模式权重为负数时就地拦住，不发请求', async (mode, initial) => {
  const { tree, submit: onSubmit } = render({ mode, initial });
  if (mode === 'create') {
    await fillRequired(tree);
  }
  type(tree, 'channel-form-weight', '-1');
  await submitForm(tree);

  expect(onSubmit).not.toHaveBeenCalled();
  expect(textsOf(tree).join('\n')).toContain('权重不能为负数');
});

test('创建模式仍然对空的可选字段发 null', async () => {
  const { tree, submit: onSubmit } = render();
  await fillRequired(tree);
  // 连默认的自动禁用也清掉：创建模式下“空”就是 null。
  type(tree, 'channel-form-auto-ban', '');
  await submitForm(tree);

  expect(onSubmit.mock.calls[0][0]).toMatchObject({
    base_url: null,
    model_mapping: null,
    priority: null,
    weight: null,
    test_model: null,
    auto_ban: null,
    remark: null,
    setting: null,
    param_override: null,
    header_override: null,
    settings: null,
  });
});

test.each([
  [{ name: '' }, '请输入渠道名称'],
  [{ models: '' }, '请输入模型列表'],
  [{ key: '' }, '请输入渠道密钥'],
])('创建时必填项缺失会拦住提交：%p', async (override, message) => {
  const { tree, submit: onSubmit } = render();
  await fillRequired(tree);
  Object.entries(override).forEach(([field, value]) => {
    type(tree, `channel-form-${field}`, value);
  });
  await submitForm(tree);

  expect(onSubmit).not.toHaveBeenCalled();
  const error = tree.root.findByProps({ testID: 'channel-form-error' });
  expect(
    error.findAllByType(Text).map(node => node.props.children).join(''),
  ).toBe(message);
});

test.each(['setting', 'param_override', 'header_override', 'settings', 'model_mapping'])(
  '%s 填了就必须是合法 JSON',
  async field => {
    const { tree, submit: onSubmit } = render();
    await fillRequired(tree);
    type(tree, `channel-form-${field.replace('_', '-')}`, '{oops}');
    await submitForm(tree);

    expect(onSubmit).not.toHaveBeenCalled();
    expect(textsOf(tree).join('\n')).toContain('不是合法的 JSON');
  },
);

test.each([
  ['priority', '1.5'],
  ['priority', 'abc'],
  ['weight', '-2.5'],
  ['auto-ban', '2.5'],
])('%s 只接受整数：%s', async (field, value) => {
  const { tree, submit: onSubmit } = render();
  await fillRequired(tree);
  type(tree, `channel-form-${field}`, value);
  await submitForm(tree);

  expect(onSubmit).not.toHaveBeenCalled();
  expect(textsOf(tree).join('\n')).toContain('必须是整数');
});

test('同一帧内连点提交只交一次；失败保留弹窗并就地报错', async () => {
  const pending = deferred<void>();
  const { tree, submit: onSubmit } = render({
    onSubmit: () => pending.promise,
  });
  await fillRequired(tree);

  await ReactTestRenderer.act(async () => {
    const button = tree.root.findByProps({ testID: 'channel-form-submit' });
    button.props.onPress();
    button.props.onPress();
  });
  expect(onSubmit).toHaveBeenCalledTimes(1);

  await ReactTestRenderer.act(async () => {
    pending.reject(new Error('渠道名称已存在'));
  });

  // 失败不关弹窗：字段还在，错误贴在弹窗里。
  expect(tree.root.findAllByProps({ testID: 'channel-form-name' })).not.toHaveLength(
    0,
  );
  const error = tree.root.findByProps({ testID: 'channel-form-error' });
  expect(error.props.accessibilityRole).toBe('alert');
  expect(error.props.accessibilityLiveRegion).toBe('polite');
  expect(
    error.findAllByType(Text).map(node => node.props.children).join(''),
  ).toBe('渠道名称已存在');

  // 闩已复位：改完可以再交一次。
  const retry = deferred<void>();
  const { tree: retryTree, submit: retrySubmit } = render({
    onSubmit: () => retry.promise,
  });
  await fillRequired(retryTree);
  await submitForm(retryTree);
  await ReactTestRenderer.act(async () => {
    retry.resolve();
  });
  expect(retrySubmit).toHaveBeenCalledTimes(1);
});

test('弹窗声明为模态、标题是 header、整体包在 KeyboardAvoidingView 里', () => {
  const { tree } = render();
  const sheet = tree.root.findByProps({ testID: 'channel-form' });
  expect(sheet.props.accessibilityViewIsModal).toBe(true);
  expect(tree.root.findAllByType(KeyboardAvoidingView)).toHaveLength(1);
  const header = tree.root
    .findAllByType(Text)
    .filter(node => node.props.accessibilityRole === 'header');
  expect(header.map(node => node.props.children)).toContain('创建渠道');
});

test('编辑模式的标题和提交按钮都写明是保存', () => {
  const { tree } = render({ mode: 'edit', initial: channel() });
  const header = tree.root
    .findAllByType(Text)
    .filter(node => node.props.accessibilityRole === 'header');
  expect(header.map(node => node.props.children)).toContain('编辑渠道');
  expect(
    tree.root.findByProps({ testID: 'channel-form-submit' }).props
      .accessibilityLabel,
  ).toBe('保存渠道');
});

test('类型不是正整数时报错，不发请求', async () => {
  const { tree, submit: onSubmit } = render();
  await fillRequired(tree);
  type(tree, 'channel-form-type', '0');
  await submitForm(tree);

  expect(onSubmit).not.toHaveBeenCalled();
  expect(textsOf(tree).join('\n')).toContain('请输入有效的渠道类型');
});

test('名称和模型先 trim 再校验', async () => {
  const { tree, submit: onSubmit } = render();
  type(tree, 'channel-form-name', '   ');
  type(tree, 'channel-form-models', '  ');
  await submitForm(tree);

  expect(onSubmit).not.toHaveBeenCalled();
  expect(textsOf(tree).join('\n')).toContain('请输入渠道名称');
});

test('弹窗里没有任何明文密钥的展示', async () => {
  const { tree } = render({ mode: 'edit', initial: channel() });
  const inputs = tree.root.findAllByType(TextInput);
  inputs.forEach(input => {
    expect(String(input.props.value ?? '')).not.toBe(
      'sk-channel-secret-abcdef',
    );
  });
  expect(textsOf(tree).join('\n')).not.toContain('sk-channel-secret-abcdef');
});

test('提交在飞时关不掉弹窗：关闭按钮和返回键都被拦住', async () => {
  const pending = deferred<void>();
  const { tree, close: onClose } = render({
    onSubmit: () => pending.promise,
  });
  await fillRequired(tree);
  await submitForm(tree);

  const closeButton = tree.root.findByProps({
    accessibilityLabel: '关闭创建渠道',
  });
  expect(closeButton.props.accessibilityState.disabled).toBe(true);
  await ReactTestRenderer.act(async () => {
    closeButton.props.onPress();
  });
  await ReactTestRenderer.act(async () => {
    tree.root.findByType(Modal).props.onRequestClose();
  });
  expect(onClose).not.toHaveBeenCalled();

  // 提交落地之后恢复可关闭，返回键也重新生效。
  await ReactTestRenderer.act(async () => {
    pending.resolve();
  });
  expect(
    tree.root.findByProps({ accessibilityLabel: '关闭创建渠道' }).props
      .accessibilityState.disabled,
  ).toBe(false);
  await ReactTestRenderer.act(async () => {
    tree.root.findByType(Modal).props.onRequestClose();
  });
  expect(onClose).toHaveBeenCalledTimes(1);
});

test('提交失败后弹窗仍然可以关闭', async () => {
  const { tree, close: onClose } = render({
    onSubmit: async () => {
      throw new Error('渠道名称已存在');
    },
  });
  await fillRequired(tree);
  await submitForm(tree);

  expect(textsOf(tree).join('\n')).toContain('渠道名称已存在');
  await ReactTestRenderer.act(async () => {
    tree.root
      .findByProps({ accessibilityLabel: '关闭创建渠道' })
      .props.onPress();
  });
  expect(onClose).toHaveBeenCalledTimes(1);
});
