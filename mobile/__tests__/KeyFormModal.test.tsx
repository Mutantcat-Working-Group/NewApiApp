import React from 'react';
import { Text } from 'react-native';
import ReactTestRenderer from 'react-test-renderer';
import KeyFormModal from '../src/components/KeyFormModal';
import type { TokenPayload } from '../src/types';

type SubmitMock = jest.Mock<Promise<void>, [TokenPayload]>;

function submitMock(
  implementation: (payload: TokenPayload) => Promise<void> = async () =>
    undefined,
): SubmitMock {
  return jest.fn(implementation);
}

function payloadOf(onSubmit: SubmitMock): TokenPayload {
  const calls = onSubmit.mock.calls;
  const last = calls[calls.length - 1];
  if (!last) {
    throw new Error('onSubmit 没有被调用');
  }
  return last[0];
}

function textsOf(tree: ReactTestRenderer.ReactTestRenderer): string[] {
  return tree.root
    .findAllByType(Text)
    .map(node => [node.props.children].flat(Infinity).join(''));
}

function render(onSubmit: (payload: TokenPayload) => Promise<void>) {
  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  ReactTestRenderer.act(() => {
    tree = ReactTestRenderer.create(
      <KeyFormModal
        defaultGroup="vip"
        onClose={() => undefined}
        onSubmit={onSubmit}
      />,
    );
  });
  return tree!;
}

async function type(
  tree: ReactTestRenderer.ReactTestRenderer,
  testID: string,
  value: string,
): Promise<void> {
  await ReactTestRenderer.act(async () => {
    tree.root.findByProps({ testID }).props.onChangeText(value);
  });
}

async function toggle(
  tree: ReactTestRenderer.ReactTestRenderer,
  label: string,
  value: boolean,
): Promise<void> {
  await ReactTestRenderer.act(async () => {
    tree.root
      .findByProps({ accessibilityLabel: label })
      .props.onValueChange(value);
  });
}

async function submit(
  tree: ReactTestRenderer.ReactTestRenderer,
): Promise<void> {
  await ReactTestRenderer.act(async () => {
    tree.root.findByProps({ testID: 'key-form-submit' }).props.onPress();
  });
}

test('默认提交无限额度、永不过期的固定 payload', async () => {
  const onSubmit = submitMock();
  const tree = render(onSubmit);

  await type(tree, 'key-form-name', '  生产密钥  ');
  await submit(tree);

  expect(onSubmit).toHaveBeenCalledTimes(1);
  expect(payloadOf(onSubmit)).toEqual({
    name: '生产密钥',
    expired_time: -1,
    remain_quota: 0,
    unlimited_quota: true,
    model_limits_enabled: false,
    group: 'vip',
    cross_group_retry: false,
  });
});

test('名称为空时拒绝提交并提示', async () => {
  const onSubmit = submitMock();
  const tree = render(onSubmit);

  await type(tree, 'key-form-name', '   ');
  await submit(tree);

  expect(onSubmit).not.toHaveBeenCalled();
  expect(textsOf(tree)).toContain('请输入密钥名称');
});

test('限额模式校验额度，并把它写进 payload', async () => {
  const onSubmit = submitMock();
  const tree = render(onSubmit);

  await type(tree, 'key-form-name', '限额密钥');
  await toggle(tree, '无限额度', false);
  expect(
    tree.root.findByProps({ testID: 'key-form-quota' }).props.editable,
  ).toBe(true);

  await type(tree, 'key-form-quota', 'abc');
  await submit(tree);
  expect(onSubmit).not.toHaveBeenCalled();
  expect(textsOf(tree)).toContain('请输入有效的剩余额度（不能为负）');

  await type(tree, 'key-form-quota', '-1');
  await submit(tree);
  expect(onSubmit).not.toHaveBeenCalled();

  await type(tree, 'key-form-quota', '500000');
  await submit(tree);
  expect(onSubmit).toHaveBeenCalledTimes(1);
  expect(payloadOf(onSubmit)).toMatchObject({
    remain_quota: 500000,
    unlimited_quota: false,
  });
});

test('无限额度时额度输入框禁用且额度归零', async () => {
  const onSubmit = submitMock();
  const tree = render(onSubmit);

  await type(tree, 'key-form-name', '无限密钥');
  expect(
    tree.root.findByProps({ testID: 'key-form-quota' }).props.editable,
  ).toBe(false);
  await type(tree, 'key-form-quota', '999');
  await submit(tree);

  expect(payloadOf(onSubmit)).toMatchObject({
    remain_quota: 0,
    unlimited_quota: true,
  });
});

test('自定义过期时间必须是合法且晚于现在的时间戳', async () => {
  const onSubmit = submitMock();
  const tree = render(onSubmit);

  await type(tree, 'key-form-name', '限时密钥');
  await toggle(tree, '永不过期', false);
  expect(
    tree.root.findAllByProps({ testID: 'key-form-date' }).length,
  ).toBeGreaterThan(0);

  await type(tree, 'key-form-date', '2000-01-01');
  await submit(tree);
  expect(onSubmit).not.toHaveBeenCalled();
  expect(textsOf(tree)).toContain('请输入将来的过期日期（YYYY-MM-DD）');

  await type(tree, 'key-form-date', '2030-01-01');
  await submit(tree);
  expect(onSubmit).toHaveBeenCalledTimes(1);
  expect(payloadOf(onSubmit).expired_time).toBe(
    Math.floor(new Date('2030-01-01T00:00:00').getTime() / 1000),
  );
});

test('分组留空回落到 default', async () => {
  const onSubmit = submitMock();
  const tree = render(onSubmit);

  await type(tree, 'key-form-name', '默认分组密钥');
  await type(tree, 'key-form-group', '   ');
  await submit(tree);

  expect(payloadOf(onSubmit).group).toBe('default');
});

test('提交失败保留弹窗并显示错误', async () => {
  const onSubmit = submitMock(async () => {
    throw new Error('密钥名称已存在');
  });
  const tree = render(onSubmit);

  await type(tree, 'key-form-name', '重复密钥');
  await submit(tree);

  expect(textsOf(tree)).toContain('密钥名称已存在');
  // 弹窗还在：输入框依然可编辑。
  expect(
    tree.root.findAllByProps({ testID: 'key-form-name' }).length,
  ).toBeGreaterThan(0);
});

test('关闭按钮回传给父级', async () => {
  const onClose = jest.fn();
  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  ReactTestRenderer.act(() => {
    tree = ReactTestRenderer.create(
      <KeyFormModal
        defaultGroup="vip"
        onClose={onClose}
        onSubmit={async () => undefined}
      />,
    );
  });

  await ReactTestRenderer.act(async () => {
    tree!.root
      .findByProps({ accessibilityLabel: '关闭创建密钥' })
      .props.onPress();
  });
  expect(onClose).toHaveBeenCalledTimes(1);
});
