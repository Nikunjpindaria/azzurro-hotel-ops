import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { RateLimiter } from '../src/api/rateLimiter.js';

describe('RateLimiter', () => {
  it('enforces smooth spacing below max req/sec under bursts', async () => {
    const limiter = new RateLimiter(10); // >= 100ms apart
    const timestamps = [];
    await Promise.all(
      [1, 2, 3, 4].map(() =>
        limiter.schedule(async () => {
          timestamps.push(Date.now());
        })
      )
    );
    assert.equal(timestamps.length, 4);
    for (let i = 1; i < timestamps.length; i++) {
      assert.ok(
        timestamps[i] - timestamps[i - 1] >= 85,
        `Expected spacing >= 85ms, got ${timestamps[i] - timestamps[i - 1]}ms`
      );
    }
  });
});
