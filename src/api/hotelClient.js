import { RateLimiter } from './rateLimiter.js';

export class HotelApiError extends Error {
  constructor(message, { status = null, body = null, path = null, retryable = false } = {}) {
    super(message);
    this.name = 'HotelApiError';
    this.status = status;
    this.body = body;
    this.path = path;
    this.retryable = retryable;
  }
}

/**
 * Resilient HTTP client for the Azzurro Hotels API.
 * - Rate-limited strictly below 5 req/sec
 * - Exponential backoff with jitter for 429, 5xx, and transient network errors
 * - Tracks latest hotel_time from every response
 * - Avoids blind retries on non-idempotent POST /reply if ambiguous
 */
export class HotelClient {
  constructor({
    baseUrl,
    apiKey,
    maxRequestsPerSecond = 3.5,
    requestTimeoutMs = 10000,
    maxRetries = 4,
    logger = null,
    fetchImpl = globalThis.fetch,
  }) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.apiKey = apiKey;
    this.requestTimeoutMs = requestTimeoutMs;
    this.maxRetries = maxRetries;
    this.logger = logger;
    this.fetchImpl = fetchImpl;
    this.rateLimiter = new RateLimiter(maxRequestsPerSecond);
    this.lastHotelTime = null;
    this.stats = {
      requests: 0,
      retries: 0,
      errors: 0,
      rateLimited: 0,
    };
  }

  _buildUrl(endpoint) {
    const clean = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
    return `${this.baseUrl}${clean}`;
  }

  _computeBackoffMs(attempt, retryAfterHeader = null) {
    if (retryAfterHeader) {
      const seconds = Number(retryAfterHeader);
      if (Number.isFinite(seconds) && seconds > 0) {
        return Math.min(seconds * 1000 + 150, 15000);
      }
    }
    const base = 350 * Math.pow(2, attempt);
    const jitter = Math.floor(Math.random() * 200);
    return Math.min(base + jitter, 10000);
  }

  async request(method, endpoint, { body = undefined, idempotent = true } = {}) {
    const url = this._buildUrl(endpoint);
    const maxAttempts = idempotent ? this.maxRetries + 1 : 2;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      let response;
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), this.requestTimeoutMs);

      try {
        response = await this.rateLimiter.schedule(async () => {
          this.stats.requests += 1;
          return this.fetchImpl(url, {
            method,
            headers: {
              Authorization: `Bearer ${this.apiKey}`,
              Accept: 'application/json',
              ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
            },
            body: body !== undefined ? JSON.stringify(body) : undefined,
            signal: controller.signal,
          });
        });
      } catch (err) {
        clearTimeout(timeoutId);
        this.stats.errors += 1;
        const canRetry = idempotent && attempt + 1 < maxAttempts;
        if (!canRetry) {
          throw new HotelApiError(`Network error on ${method} ${endpoint}: ${err.message}`, {
            path: endpoint,
            retryable: true,
          });
        }
        this.stats.retries += 1;
        const waitMs = this._computeBackoffMs(attempt);
        this.logger?.warn(`Retrying ${method} ${endpoint} after network error (${waitMs}ms)`, {
          error: err.message,
          attempt: attempt + 1,
        });
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      } finally {
        clearTimeout(timeoutId);
      }

      const text = await response.text();
      let parsed = null;
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = { raw: text };
        }
      }

      if (parsed && typeof parsed === 'object' && parsed.hotel_time !== undefined) {
        this.lastHotelTime = parsed.hotel_time;
      }

      if (response.ok) {
        return parsed ?? {};
      }

      const status = response.status;
      if (status === 429) {
        this.stats.rateLimited += 1;
      }

      const retryable = status === 429 || status === 408 || (status >= 500 && status <= 599);
      const canRetry = retryable && attempt + 1 < maxAttempts && (idempotent || status === 429);

      if (!canRetry) {
        this.stats.errors += 1;
        const detail =
          parsed && typeof parsed === 'object'
            ? parsed.error || parsed.message || JSON.stringify(parsed)
            : text;
        throw new HotelApiError(`${method} ${endpoint} failed with HTTP ${status}: ${detail}`, {
          status,
          body: parsed,
          path: endpoint,
          retryable,
        });
      }

      this.stats.retries += 1;
      const waitMs = this._computeBackoffMs(attempt, response.headers?.get?.('retry-after'));
      this.logger?.warn(`Retrying ${method} ${endpoint} after HTTP ${status} (${waitMs}ms)`, {
        attempt: attempt + 1,
      });
      await new Promise((r) => setTimeout(r, waitMs));
    }

    throw new HotelApiError(`${method} ${endpoint} exhausted retries`, {
      path: endpoint,
      retryable: true,
    });
  }

  getStatus() {
    return this.request('GET', '/status');
  }

  getRooms() {
    return this.request('GET', '/rooms');
  }

  getBookings(page = 1) {
    const suffix = page > 1 ? `?page=${encodeURIComponent(page)}` : '';
    return this.request('GET', `/bookings${suffix}`);
  }

  getEvents(after = 0) {
    return this.request('GET', `/events?after=${encodeURIComponent(after)}`);
  }

  assignRoom(bookingId, room) {
    return this.request('POST', '/assign', {
      body: { booking_id: bookingId, room: Number(room) },
      idempotent: true,
    });
  }

  cleanRoom(room) {
    return this.request('POST', '/clean', {
      body: { room: Number(room) },
      idempotent: false,
    });
  }

  repairRoom(room) {
    return this.request('POST', '/repair', {
      body: { room: Number(room) },
      idempotent: false,
    });
  }

  replyMessage({ message_id, text, topics, escalate }) {
    return this.request('POST', '/reply', {
      body: {
        message_id,
        text,
        topics,
        escalate: Boolean(escalate),
      },
      // POST /reply can only be called once per message; retry only on 429 (handled above).
      idempotent: false,
    });
  }
}
