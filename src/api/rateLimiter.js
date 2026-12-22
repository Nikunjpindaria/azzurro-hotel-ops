/**
 * Strict FIFO rate limiter ensuring outbound requests never exceed
 * `maxRequestsPerSecond` (and enforces a smooth minimum interval so bursts
 * never trip an older system's per-second window).
 */
export class RateLimiter {
  constructor(maxRequestsPerSecond = 3.5) {
    if (!Number.isFinite(maxRequestsPerSecond) || maxRequestsPerSecond <= 0) {
      throw new Error('maxRequestsPerSecond must be a positive number');
    }
    this.maxRequestsPerSecond = maxRequestsPerSecond;
    this.minIntervalMs = Math.ceil(1000 / maxRequestsPerSecond);
    this.nextAvailableAt = 0;
    this.chain = Promise.resolve();
  }

  async schedule(fn) {
    const run = async () => {
      const now = Date.now();
      const waitMs = Math.max(0, this.nextAvailableAt - now);
      if (waitMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
      this.nextAvailableAt = Date.now() + this.minIntervalMs;
      return fn();
    };

    const resultPromise = this.chain.then(run, run);
    // Keep queue moving even if a request rejects.
    this.chain = resultPromise.catch(() => {});
    return resultPromise;
  }
}
