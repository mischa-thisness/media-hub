/**
 * Bounded LRU-ish TTL cache with singleflight in-flight deduplication and
 * stale-while-revalidate support to prevent memory growth and cold-cache stalls.
 */
export class TtlCache {
  private readonly store = new Map<string, { exp: number; staleExp: number; data: unknown }>();
  private readonly inflight = new Map<string, Promise<unknown>>();
  private readonly maxEntries: number;

  constructor(maxEntries = 400) {
    this.maxEntries = Math.max(16, maxEntries);
  }

  async getOrSet<T>(key: string, ttlMs: number, fn: () => Promise<T>): Promise<T> {
    const now = Date.now();
    const hit = this.store.get(key);
    if (hit && hit.exp > now) {
      // Refresh recency order
      this.store.delete(key);
      this.store.set(key, hit);
      return hit.data as T;
    }
    if (hit) {
      this.store.delete(key);
    }

    const existing = this.inflight.get(key);
    if (existing) {
      return existing as Promise<T>;
    }

    const p = fn()
      .then((data) => {
        this.set(key, data, ttlMs);
        return data;
      })
      .finally(() => {
        this.inflight.delete(key);
      });
    this.inflight.set(key, p);
    return p;
  }

  /**
   * Stale-While-Revalidate:
   * - Fresh hit (< freshTtlMs): returns immediately.
   * - Stale hit (< staleTtlMs): returns cached value immediately in <1ms and triggers one background refresh.
   * - Miss: deduplicates concurrent callers via singleflight.
   */
  async getOrSetStale<T>(key: string, freshTtlMs: number, staleTtlMs: number, fn: () => Promise<T>): Promise<T> {
    const now = Date.now();
    const hit = this.store.get(key);
    if (hit && hit.exp > now) {
      this.store.delete(key);
      this.store.set(key, hit);
      return hit.data as T;
    }
    if (hit && hit.staleExp > now) {
      // Refresh recency and revalidate quietly in background (singleflight)
      this.store.delete(key);
      this.store.set(key, hit);
      if (!this.inflight.has(key)) {
        const bg = fn()
          .then((data) => {
            this.set(key, data, freshTtlMs, staleTtlMs);
            return data;
          })
          .catch(() => hit.data)
          .finally(() => {
            this.inflight.delete(key);
          });
        this.inflight.set(key, bg);
      }
      return hit.data as T;
    }
    if (hit) {
      this.store.delete(key);
    }

    const existing = this.inflight.get(key);
    if (existing) {
      return existing as Promise<T>;
    }

    const p = fn()
      .then((data) => {
        this.set(key, data, freshTtlMs, staleTtlMs);
        return data;
      })
      .finally(() => {
        this.inflight.delete(key);
      });
    this.inflight.set(key, p);
    return p;
  }

  set<T>(key: string, data: T, ttlMs: number, staleTtlMs?: number): void {
    const now = Date.now();
    if (this.store.has(key)) {
      this.store.delete(key);
    }
    const effStale = staleTtlMs != null ? Math.max(ttlMs, staleTtlMs) : ttlMs;
    this.store.set(key, { exp: now + ttlMs, staleExp: now + effStale, data });

    if (this.store.size > this.maxEntries) {
      this.prune(now);
    }
  }

  private prune(now: number): void {
    // First remove fully expired entries
    for (const [k, v] of this.store) {
      if (v.staleExp <= now) {
        this.store.delete(k);
      }
    }
    // Evict oldest entries if still over capacity
    while (this.store.size > this.maxEntries) {
      const oldest = this.store.keys().next().value;
      if (oldest === undefined) break;
      this.store.delete(oldest);
    }
  }

  clear(): void {
    this.store.clear();
    this.inflight.clear();
  }

  get size(): number {
    return this.store.size;
  }
}
