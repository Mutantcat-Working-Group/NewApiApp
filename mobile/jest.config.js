module.exports = {
  preset: '@react-native/jest-preset',
  setupFiles: ['<rootDir>/jest.setup.js'],
  // pnpm nests packages under .pnpm; keep transforming React Native wherever
  // it appears instead of ignoring the whole nested node_modules tree.
  transformIgnorePatterns: [
    'node_modules/(?!.*(?:react-native|@react-native)/)',
  ],
  testPathIgnorePatterns: [
    '/node_modules/',
    '<rootDir>/__tests__/async-storage-mock\\.js$',
  ],
};
