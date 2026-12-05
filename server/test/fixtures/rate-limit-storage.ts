import type { ThrottlerStorage } from '@nestjs/throttler';
import { createHash, randomUUID } from 'node:crypto';

export function namespaceRateLimitStorage(storage: ThrottlerStorage): void {
  const increment = storage.increment.bind(storage);
  const namespace = randomUUID();
  storage.increment = (key, ttl, limit, blockDuration, throttlerName) =>
    increment(
      createHash('sha256').update(namespace).update(key).digest('hex'),
      ttl,
      limit,
      blockDuration,
      throttlerName,
    );
}
