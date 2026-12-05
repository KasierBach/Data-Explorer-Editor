import { Test, type TestingModule } from '@nestjs/testing';
import { ThrottlerModule, ThrottlerStorage } from '@nestjs/throttler';
import { ThrottlerStorageRedisService } from '@nest-lab/throttler-storage-redis';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import Redis from 'ioredis';
import { namespaceRateLimitStorage } from './fixtures/rate-limit-storage';

const { cleanupRateLimitFixture, trackRateLimitKeys } = createRequire(
  __filename,
)('./fixtures/rate-limit-cleanup.cjs') as {
  cleanupRateLimitFixture(options: {
    client: Redis | undefined;
    keys: Set<string>;
    apps: TestingModule[];
    closeApp(app: TestingModule): Promise<void>;
  }): Promise<void>;
  trackRateLimitKeys(
    client: ThrottlerStorageRedisService['redis'],
    keys: Set<string>,
  ): () => void;
};

describe('R10 isolated fixture rate limits', () => {
  let control: Redis;
  const apps: TestingModule[] = [];
  const keys = new Set<string>();
  const restorers: Array<() => void> = [];

  beforeAll(async () => {
    const redisUrl = process.env.E2E_REDIS_URL;
    if (!redisUrl) throw new Error('R10 requires the local E2E Redis URL');
    control = new Redis(redisUrl, {
      lazyConnect: true,
      connectTimeout: 2_000,
      commandTimeout: 2_000,
      maxRetriesPerRequest: 0,
      enableOfflineQueue: false,
      retryStrategy: () => null,
    });
    control.on('error', () => {});
    await control.connect();
    // Exercise the Redis throttler without starting services unrelated to rate limits.
    for (let fixture = 0; fixture < 2; fixture += 1) {
      const app = await Test.createTestingModule({
        imports: [
          ThrottlerModule.forRoot({
            throttlers: [{ ttl: 60_000, limit: 5 }],
            storage: new ThrottlerStorageRedisService(redisUrl),
          }),
        ],
      }).compile();
      apps.push(app);
      await app.init();
      const storage = app.get<ThrottlerStorageRedisService>(ThrottlerStorage);
      namespaceRateLimitStorage(storage);
      restorers.push(trackRateLimitKeys(storage.redis, keys));
    }
  });

  afterAll(async () => {
    for (const restore of restorers) restore();
    await cleanupRateLimitFixture({
      client: control,
      keys,
      apps,
      closeApp: (app) => app.close(),
    });
  });

  it('keeps the native limit within an app without carrying its IP bucket into another fixture', async () => {
    const key = createHash('sha256').update(randomUUID()).digest('hex');
    const [first, second] = apps;
    const firstStorage =
      first.get<ThrottlerStorageRedisService>(ThrottlerStorage);
    const secondStorage =
      second.get<ThrottlerStorageRedisService>(ThrottlerStorage);
    for (let hit = 1; hit <= 6; hit += 1) {
      const result = await firstStorage.increment(
        key,
        60_000,
        5,
        60_000,
        'default',
      );
      expect(result.totalHits).toBe(hit);
      expect(result.isBlocked).toBe(hit > 5);
    }

    const independent = await secondStorage.increment(
      key,
      60_000,
      5,
      60_000,
      'default',
    );
    expect(independent.totalHits).toBe(1);
    expect(independent.isBlocked).toBe(false);
    const stillBlocked = await firstStorage.increment(
      key,
      60_000,
      5,
      60_000,
      'default',
    );
    expect(stillBlocked.totalHits).toBe(7);
    expect(stillBlocked.isBlocked).toBe(true);
    expect(keys.size).toBe(4);
    expect(new Set([...keys].map((value) => value.split('}:')[0])).size).toBe(
      2,
    );
  });
});
