const values = new Map();

const asyncStorage = {
  getItem: jest.fn(async key => values.get(key) ?? null),
  setItem: jest.fn(async (key, value) => {
    values.set(key, value);
  }),
  removeItem: jest.fn(async key => {
    values.delete(key);
  }),
  getAllKeys: jest.fn(async () => [...values.keys()]),
  clear: jest.fn(async () => {
    values.clear();
  }),
};

module.exports = {
  __esModule: true,
  default: asyncStorage,
};
