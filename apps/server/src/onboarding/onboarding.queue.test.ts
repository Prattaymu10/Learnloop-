import { describe, expect, it } from 'vitest';
import { parseRedisConnectionOptions } from './onboarding.queue';

describe('parseRedisConnectionOptions', () => {
  it('parses host, port and numeric db from redis:// URLs', () => {
    expect(parseRedisConnectionOptions('redis://localhost:6379/2')).toEqual({
      host: 'localhost',
      port: 6379,
      db: 2,
      maxRetriesPerRequest: null,
    });
  });

  it('decodes credentials and enables TLS for rediss:// URLs', () => {
    expect(parseRedisConnectionOptions('rediss://user:p%40ss@redis.example.com:6380')).toEqual({
      host: 'redis.example.com',
      port: 6380,
      username: 'user',
      password: 'p@ss',
      tls: {},
      maxRetriesPerRequest: null,
    });
  });

  it('defaults to port 6379 and rejects non-redis schemes', () => {
    const parsed = parseRedisConnectionOptions('redis://cache.local');
    expect(parsed).toMatchObject({ host: 'cache.local', port: 6379 });
    expect(() => parseRedisConnectionOptions('http://localhost:6379')).toThrow(/redis:\/\//);
  });
});
