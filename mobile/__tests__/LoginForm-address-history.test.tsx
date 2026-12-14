import React from 'react';
import { Modal, Text, TextInput } from 'react-native';
import ReactTestRenderer from 'react-test-renderer';
import LoginForm from '../src/components/LoginForm';
import { LoginVerificationRequiredError, NewApiClient } from '../src/api';
import {
  addAddress,
  clearAddresses,
  listAddresses,
  removeAddress,
} from '../src/address-history';
import type { LoginChallenge, LoginResult } from '../src/types';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('../__tests__/async-storage-mock'),
);

jest.mock('../src/address-history', () => ({
  ...jest.requireActual('../src/address-history'),
  listAddresses: jest.fn(),
  addAddress: jest.fn(),
  removeAddress: jest.fn(),
  clearAddresses: jest.fn(),
}));

const mockedListAddresses = jest.mocked(listAddresses);
const mockedAddAddress = jest.mocked(addAddress);
const mockedRemoveAddress = jest.mocked(removeAddress);
const mockedClearAddresses = jest.mocked(clearAddresses);

const challenge: LoginChallenge = {
  require_verification: true,
  flow_token: 'flow-token',
  expires_at: 4_000_000_000,
  methods: [{ method: '2fa', available: true }],
};

function pressableWithText(
  tree: ReactTestRenderer.ReactTestRenderer,
  text: string,
): ReactTestRenderer.ReactTestInstance {
  const textNode = tree.root
    .findAllByType(Text)
    .find(node => node.props.children === text);
  let node = textNode?.parent;
  while (node) {
    if (typeof node.props.onPress === 'function') return node;
    node = node.parent;
  }
  throw new Error(`No pressable found with text: ${text}`);
}

async function pressText(
  tree: ReactTestRenderer.ReactTestRenderer,
  text: string,
): Promise<void> {
  await ReactTestRenderer.act(async () => {
    pressableWithText(tree, text).props.onPress();
  });
}

async function setInput(
  tree: ReactTestRenderer.ReactTestRenderer,
  index: number,
  value: string,
): Promise<void> {
  await ReactTestRenderer.act(async () => {
    tree.root.findAllByType(TextInput)[index].props.onChangeText(value);
  });
}

describe('LoginForm address history', () => {
  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  let onLoggedIn: jest.Mock;
  let passwordLogin: jest.SpyInstance;
  let verifyLogin: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    onLoggedIn = jest.fn();
    mockedListAddresses.mockResolvedValue([]);
    mockedAddAddress.mockResolvedValue(undefined);
    mockedRemoveAddress.mockResolvedValue(undefined);
    mockedClearAddresses.mockResolvedValue(undefined);
    passwordLogin = jest
      .spyOn(NewApiClient.prototype, 'passwordLogin')
      .mockResolvedValue({ access_token: 'access-token' } as LoginResult);
    verifyLogin = jest
      .spyOn(NewApiClient.prototype, 'verifyLogin')
      .mockResolvedValue({ access_token: 'access-token' } as LoginResult);
  });

  afterEach(async () => {
    await ReactTestRenderer.act(async () => {
      tree?.unmount();
    });
    tree = undefined;
    jest.restoreAllMocks();
  });

  async function renderForm(): Promise<ReactTestRenderer.ReactTestRenderer> {
    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<LoginForm onLoggedIn={onLoggedIn} />);
    });
    return tree!;
  }

  test('loads saved addresses on mount', async () => {
    mockedListAddresses.mockResolvedValue(['https://saved.example']);

    await renderForm();

    expect(mockedListAddresses).toHaveBeenCalledTimes(1);
  });

  test('records the trimmed address only after password login succeeds', async () => {
    const form = await renderForm();
    await setInput(form, 0, '  https://relay.example///  ');
    await setInput(form, 1, ' alice ');
    await setInput(form, 2, 'secret');

    await pressText(form, '登录');

    expect(passwordLogin).toHaveBeenCalledWith('alice', 'secret');
    expect(mockedAddAddress).toHaveBeenCalledWith('https://relay.example///');
    expect(passwordLogin.mock.invocationCallOrder[0]).toBeLessThan(
      mockedAddAddress.mock.invocationCallOrder[0],
    );
    expect(onLoggedIn).toHaveBeenCalledTimes(1);
  });

  test('does not record an address after a failed password login', async () => {
    passwordLogin.mockRejectedValueOnce(new Error('invalid credentials'));
    const form = await renderForm();
    await setInput(form, 0, 'https://relay.example');
    await setInput(form, 1, 'alice');
    await setInput(form, 2, 'secret');

    await pressText(form, '登录');

    expect(mockedAddAddress).not.toHaveBeenCalled();
    expect(onLoggedIn).not.toHaveBeenCalled();
    expect(
      form.root.findAllByType(Text).map(node => node.props.children),
    ).toContain('invalid credentials');
  });

  test('records the address only after two-factor verification succeeds', async () => {
    passwordLogin.mockRejectedValueOnce(
      new LoginVerificationRequiredError('verification required', challenge),
    );
    const form = await renderForm();
    await setInput(form, 0, 'https://relay.example/');
    await setInput(form, 1, 'alice');
    await setInput(form, 2, 'secret');

    await pressText(form, '登录');
    expect(mockedAddAddress).not.toHaveBeenCalled();

    await setInput(form, 0, '123456');
    await pressText(form, '验证并登录');

    expect(verifyLogin).toHaveBeenCalledWith('flow-token', '123456');
    expect(mockedAddAddress).toHaveBeenCalledWith('https://relay.example/');
    expect(verifyLogin.mock.invocationCallOrder[0]).toBeLessThan(
      mockedAddAddress.mock.invocationCallOrder[0],
    );
    expect(onLoggedIn).toHaveBeenCalledTimes(1);
  });

  test('does not record an address after failed two-factor verification', async () => {
    passwordLogin.mockRejectedValueOnce(
      new LoginVerificationRequiredError('verification required', challenge),
    );
    verifyLogin.mockRejectedValueOnce(new Error('invalid code'));
    const form = await renderForm();
    await setInput(form, 0, 'https://relay.example');
    await setInput(form, 1, 'alice');
    await setInput(form, 2, 'secret');

    await pressText(form, '登录');
    await setInput(form, 0, '123456');
    await pressText(form, '验证并登录');

    expect(mockedAddAddress).not.toHaveBeenCalled();
    expect(onLoggedIn).not.toHaveBeenCalled();
  });

  test('selecting a saved address only fills the address field', async () => {
    mockedListAddresses.mockResolvedValue(['https://saved.example']);
    const form = await renderForm();

    await pressText(form, '历史');
    expect(form.root.findByType(Modal).props.visible).toBe(true);

    await pressText(form, 'https://saved.example');

    expect(form.root.findAllByType(TextInput)[0].props.value).toBe(
      'https://saved.example',
    );
    expect(form.root.findByType(Modal).props.visible).toBe(false);
    expect(mockedAddAddress).not.toHaveBeenCalled();
    expect(passwordLogin).not.toHaveBeenCalled();
    expect(onLoggedIn).not.toHaveBeenCalled();
  });

  test('deletes one saved address from the history modal', async () => {
    mockedListAddresses.mockResolvedValue([
      'https://a.example',
      'https://b.example',
    ]);
    const form = await renderForm();

    await pressText(form, '历史');
    await ReactTestRenderer.act(async () => {
      form.root
        .findByProps({ accessibilityLabel: '删除地址 https://a.example' })
        .props.onPress();
    });

    expect(mockedRemoveAddress).toHaveBeenCalledWith('https://a.example');
  });

  test('clears saved addresses from the history modal', async () => {
    mockedListAddresses.mockResolvedValue(['https://a.example']);
    const form = await renderForm();

    await pressText(form, '历史');
    await ReactTestRenderer.act(async () => {
      form.root
        .findByProps({ accessibilityLabel: '清空登录地址历史' })
        .props.onPress();
    });

    expect(mockedClearAddresses).toHaveBeenCalledTimes(1);
  });

  test('does not turn a successful login into a failure when history cannot be saved', async () => {
    mockedAddAddress.mockRejectedValueOnce(new Error('storage unavailable'));
    const form = await renderForm();
    await setInput(form, 0, 'https://relay.example');
    await setInput(form, 1, 'alice');
    await setInput(form, 2, 'secret');

    await pressText(form, '登录');

    expect(onLoggedIn).toHaveBeenCalledTimes(1);
  });
});
