/* global jest */
jest.mock('react-native-keychain', () => ({
  getGenericPassword: jest.fn(async () => false),
  setGenericPassword: jest.fn(async () => ({ service: 'test', storage: 'keychain' })),
  resetGenericPassword: jest.fn(async () => true),
}));
