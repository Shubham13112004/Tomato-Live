/**
 * Token-bucket rate limiting (bonus).
 *
 * Buckets are keyed by actor id (or IP for anonymous calls). Location pings get
 * their own, much higher budget because they arrive every 5 s per rider. State
 * is in-process; a horizontally scaled deployment would move the same interface
 * to Redis (`INCR` + `EXPIRE`) without touching call sites.
 */
export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
}

interface Bucket {
  tokens: number;
  updatedAt: number;
}

export class RateLimiter {
  readonly #buckets = new Map<string, Bucket>();
  readonly #enabled: boolean;
  #sweeper: NodeJS.Timeout | null = null;
  #rejected = 0;

  constructor(enabled = true) {
    this.#enabled = enabled;
    if (enabled) {
      this.#sweeper = setInterval(() => this.sweep(), 60_000);
      this.#sweeper.unref?.();
    }
  }

  /** `limitPerMinute` is the bucket capacity; refill is continuous. */
  consume(key: string, limitPerMinute: number, cost = 1): RateLimitDecision {
    if (!this.#enabled) {
      return { allowed: true, limit: limitPerMinute, remaining: limitPerMinute, retryAfterSeconds: 0 };
    }
    const now = Date.now();
    const capacity = Math.max(1, limitPerMinute);
    const bucket = this.#buckets.get(key) ?? { tokens: capacity, updatedAt: now };
    const elapsedSeconds = (now - bucket.updatedAt) / 1000;
    const refill = (capacity / 60) * elapsedSeconds;
    bucket.tokens = Math.min(capacity, bucket.tokens + refill);
    bucket.updatedAt = now;

    if (bucket.tokens < cost) {
      this.#buckets.set(key, bucket);
      this.#rejected += 1;
      const needed = cost - bucket.tokens;
      const retryAfter = Math.max(1, Math.ceil(needed / (capacity / 60)));
      return { allowed: false, limit: capacity, remaining: 0, retryAfterSeconds: retryAfter };
    }

    bucket.tokens -= cost;
    this.#buckets.set(key, bucket);
    return {
      allowed: true,
      limit: capacity,
      remaining: Math.floor(bucket.tokens),
      retryAfterSeconds: 0,
    };
  }

  sweep(): number {
    const cutoff = Date.now() - 10 * 60_000;
    let removed = 0;
    for (const [key, bucket] of this.#buckets) {
      if (bucket.updatedAt < cutoff) {
        this.#buckets.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  stats(): Record<string, number> {
    return { buckets: this.#buckets.size, rejected: this.#rejected, enabled: this.#enabled ? 1 : 0 };
  }

  stop(): void {
    if (this.#sweeper) clearInterval(this.#sweeper);
    this.#sweeper = null;
  }
}
