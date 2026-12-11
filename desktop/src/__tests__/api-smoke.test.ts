import { describe, expect, it } from 'vitest';
import { hostOf } from '../api';

describe('hostOf', () => {
  it('returns the host and port for a valid URL', () => {
    expect(hostOf('https://relay.example:8443/path')).toBe('relay.example:8443');
  });

  it('returns the original string when the URL is invalid', () => {
    expect(hostOf('not a url')).toBe('not a url');
  });
});
