import React from 'react';
import { Modal, Text, TextInput } from 'react-native';
import ReactTestRenderer from 'react-test-renderer';
import AsyncStorage from '@react-native-async-storage/async-storage';
import LoginForm from '../src/components/LoginForm';
import { listAddresses } from '../src/address-history';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('../__tests__/async-storage-mock'),
);

const HISTORY_KEY = 'newapi.base-url-history.v1';
const DELETE_A_LABEL = '删除地址 https://a.example';
const DELETE_B_LABEL = '删除地址 https://b.example';
const CLEAR_LABEL = '清空登录地址历史';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>(resolvePromise => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

async function pressByLabel(
  form: ReactTestRenderer.ReactTestRenderer,
  accessibilityLabel: string,
): Promise<void> {
  await ReactTestRenderer.act(async () => {
    await form.root.findByProps({ accessibilityLabel }).props.onPress();
  });
}

function textChildren(form: ReactTestRenderer.ReactTestRenderer): string[] {
  return form.root.findAllByType(Text).map(node => node.props.children);
}

describe('LoginForm address history integration', () => {
  let tree: ReactTestRenderer.ReactTestRenderer | undefined;

  beforeEach(async () => {
    jest.clearAllMocks();
    await AsyncStorage.clear();
  });

  afterEach(async () => {
    await ReactTestRenderer.act(async () => {
      tree?.unmount();
    });
    tree = undefined;
  });

  async function renderForm(): Promise<ReactTestRenderer.ReactTestRenderer> {
    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<LoginForm onLoggedIn={jest.fn()} />);
    });
    return tree!;
  }

  async function seedAddresses(addresses: string[]): Promise<void> {
    await AsyncStorage.setItem(HISTORY_KEY, JSON.stringify(addresses));
  }

  test('renders persisted rows with accessible modal content and title', async () => {
    await seedAddresses(['https://a.example', 'https://b.example']);
    const form = await renderForm();

    await pressByLabel(form, '查看登录地址历史');

    expect(textChildren(form)).toEqual(
      expect.arrayContaining(['https://a.example', 'https://b.example']),
    );
    expect(
      form.root.findByProps({ testID: 'login-address-history-modal' }).props
        .accessibilityViewIsModal,
    ).toBe(true);
    const title = form.root
      .findAllByType(Text)
      .find(node => node.props.children === '登录地址历史');
    expect(title?.props.accessibilityRole).toBe('header');
  });

  test('deletes a persisted address and updates storage and rendered rows', async () => {
    await seedAddresses(['https://a.example', 'https://b.example']);
    const form = await renderForm();
    await pressByLabel(form, '查看登录地址历史');

    await pressByLabel(form, DELETE_A_LABEL);

    await expect(listAddresses()).resolves.toEqual(['https://b.example']);
    expect(textChildren(form)).not.toContain('https://a.example');
    expect(textChildren(form)).toContain('https://b.example');
  });

  test('clears persisted addresses and updates storage and rendered rows', async () => {
    await seedAddresses(['https://a.example', 'https://b.example']);
    const form = await renderForm();
    await pressByLabel(form, '查看登录地址历史');

    await pressByLabel(form, CLEAR_LABEL);

    await expect(listAddresses()).resolves.toEqual([]);
    await expect(AsyncStorage.getItem(HISTORY_KEY)).resolves.toBeNull();
    expect(textChildren(form)).toContain('暂无已保存的登录地址');
    expect(textChildren(form)).not.toContain('https://a.example');
    expect(textChildren(form)).not.toContain('https://b.example');
  });

  test('serializes overlapping delete and clear presses without resurrecting rows', async () => {
    await seedAddresses(['https://a.example', 'https://b.example']);
    const form = await renderForm();
    await pressByLabel(form, '查看登录地址历史');

    await ReactTestRenderer.act(async () => {
      const deleting = form.root
        .findByProps({ accessibilityLabel: DELETE_A_LABEL })
        .props.onPress();
      const clearing = form.root
        .findByProps({ accessibilityLabel: CLEAR_LABEL })
        .props.onPress();
      await Promise.all([deleting, clearing]);
    });

    await expect(listAddresses()).resolves.toEqual([]);
    await expect(AsyncStorage.getItem(HISTORY_KEY)).resolves.toBeNull();
    expect(textChildren(form)).toContain('暂无已保存的登录地址');
  });

  test('disables mutation controls until a deferred delete completes', async () => {
    await seedAddresses(['https://a.example', 'https://b.example']);
    const form = await renderForm();
    await pressByLabel(form, '查看登录地址历史');
    const writeGate = deferred();
    const setItem = jest.mocked(AsyncStorage.setItem);
    const originalSetItem = setItem.getMockImplementation();
    if (!originalSetItem) {
      throw new Error(
        'AsyncStorage setItem mock is missing its implementation',
      );
    }
    setItem.mockImplementationOnce(async (key, value) => {
      await writeGate.promise;
      await originalSetItem(key, value);
    });

    let deleting!: Promise<void>;
    await ReactTestRenderer.act(async () => {
      deleting = form.root
        .findByProps({ accessibilityLabel: DELETE_A_LABEL })
        .props.onPress();
    });

    try {
      expect(
        form.root.findByProps({ accessibilityLabel: DELETE_B_LABEL }).props
          .disabled,
      ).toBe(true);
      expect(
        form.root.findByProps({ accessibilityLabel: CLEAR_LABEL }).props
          .disabled,
      ).toBe(true);
      await expect(listAddresses()).resolves.toEqual([
        'https://a.example',
        'https://b.example',
      ]);
    } finally {
      await ReactTestRenderer.act(async () => {
        writeGate.resolve();
        await deleting;
      });
    }

    await expect(listAddresses()).resolves.toEqual(['https://b.example']);
    expect(
      form.root.findByProps({ accessibilityLabel: DELETE_B_LABEL }).props
        .disabled,
    ).toBe(false);
    expect(
      form.root.findByProps({ accessibilityLabel: CLEAR_LABEL }).props.disabled,
    ).toBe(false);
  });

  test('keeps UI and storage consistent when a delete fails', async () => {
    await seedAddresses(['https://a.example', 'https://b.example']);
    const form = await renderForm();
    await pressByLabel(form, '查看登录地址历史');
    jest
      .mocked(AsyncStorage.setItem)
      .mockRejectedValueOnce(new Error('write failed'));

    await pressByLabel(form, DELETE_A_LABEL);

    await expect(listAddresses()).resolves.toEqual([
      'https://a.example',
      'https://b.example',
    ]);
    expect(textChildren(form)).toEqual(
      expect.arrayContaining(['https://a.example', 'https://b.example']),
    );
    expect(
      form.root.findByProps({ accessibilityLabel: DELETE_B_LABEL }).props
        .disabled,
    ).toBe(false);
    expect(
      form.root.findByProps({ accessibilityLabel: CLEAR_LABEL }).props.disabled,
    ).toBe(false);
    const error = form.root
      .findAllByType(Text)
      .find(node => node.props.children === '无法删除地址，请稍后重试');
    expect(error?.props.accessibilityRole).toBe('alert');
    expect(error?.props.accessibilityLiveRegion).toBe('polite');

    await pressByLabel(form, DELETE_A_LABEL);

    await expect(listAddresses()).resolves.toEqual(['https://b.example']);
    expect(textChildren(form)).not.toContain('https://a.example');
  });

  test('keeps UI and storage consistent when clear fails', async () => {
    await seedAddresses(['https://a.example', 'https://b.example']);
    const form = await renderForm();
    await pressByLabel(form, '查看登录地址历史');
    jest
      .mocked(AsyncStorage.removeItem)
      .mockRejectedValueOnce(new Error('remove failed'));

    await pressByLabel(form, CLEAR_LABEL);

    await expect(listAddresses()).resolves.toEqual([
      'https://a.example',
      'https://b.example',
    ]);
    expect(textChildren(form)).toEqual(
      expect.arrayContaining(['https://a.example', 'https://b.example']),
    );
    expect(
      form.root.findByProps({ accessibilityLabel: DELETE_A_LABEL }).props
        .disabled,
    ).toBe(false);
    expect(
      form.root.findByProps({ accessibilityLabel: CLEAR_LABEL }).props.disabled,
    ).toBe(false);
    const error = form.root
      .findAllByType(Text)
      .find(node => node.props.children === '无法清空地址历史，请稍后重试');
    expect(error?.props.accessibilityRole).toBe('alert');
    expect(error?.props.accessibilityLiveRegion).toBe('polite');
  });

  test('selecting a persisted address only updates the address input', async () => {
    await seedAddresses(['https://saved.example']);
    const storedBefore = await AsyncStorage.getItem(HISTORY_KEY);
    const form = await renderForm();
    await pressByLabel(form, '查看登录地址历史');

    await pressByLabel(form, '选择地址 https://saved.example');

    expect(form.root.findAllByType(TextInput)[0].props.value).toBe(
      'https://saved.example',
    );
    expect(form.root.findByType(Modal).props.visible).toBe(false);
    await expect(AsyncStorage.getItem(HISTORY_KEY)).resolves.toBe(storedBefore);
    await expect(listAddresses()).resolves.toEqual(['https://saved.example']);
  });
});
