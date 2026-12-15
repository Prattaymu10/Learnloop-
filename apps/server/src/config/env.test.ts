import { describe, expect, it } from 'vitest';
import { validateEnv } from './env';

describe('validateEnv', () => {
  it('applies sane development defaults', () => {
    const env = validateEnv({});
    expect(env.NODE_ENV).toBe('development');
    expect(env.API_PORT).toBe(4000);
    expect(env.WEB_ORIGIN).toBe('http://localhost:3000');
  });

  it('coerces numeric strings coming from process.env', () => {
    const env = validateEnv({ API_PORT: '8080' });
    expect(env.API_PORT).toBe(8080);
  });

  it('rejects an invalid port with a readable error', () => {
    expect(() => validateEnv({ API_PORT: 'not-a-port' })).toThrow(/API_PORT/);
    expect(() => validateEnv({ API_PORT: '70000' })).toThrow(/API_PORT/);
  });

  it('rejects an empty database url', () => {
    expect(() => validateEnv({ DATABASE_URL: '' })).toThrow(/DATABASE_URL/);
  });
});
