/* global jest */
jest.mock('react-native-keychain', () => ({
  getGenericPassword: jest.fn(async () => false),
  setGenericPassword: jest.fn(async () => ({ service: 'test', storage: 'keychain' })),
  resetGenericPassword: jest.fn(async () => true),
}));

// 剪贴板是原生模块，node 环境下没有实现；组件测试只需要一个可断言的替身。
jest.mock('@react-native-clipboard/clipboard', () => ({
  __esModule: true,
  default: {
    setString: jest.fn(),
    getString: jest.fn(async () => ''),
    hasString: jest.fn(async () => false),
  },
}));
