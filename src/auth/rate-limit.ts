export class RateLimiter {
  private buckets = new Map<string, number[]>();

  constructor(private clock: () => Date = () => new Date()) {}

  /**
   * Records an attempt and returns true if allowed, false if rate-limited.
   */
  consume(scope: string, key: string, maxAttempts: number, windowMs: number): boolean {
    const now = this.clock().getTime();
    const bucketKey = `${scope}:${key}`;
    const cutoff = now - windowMs;
    const entries = (this.buckets.get(bucketKey) ?? []).filter(ts => ts > cutoff);
    if (entries.length >= maxAttempts) {
      this.buckets.set(bucketKey, entries);
      return false;
    }
    entries.push(now);
    this.buckets.set(bucketKey, entries);
    if (this.buckets.size > 5000) {
      this.prune(windowMs);
    }
    return true;
  }

  private prune(maxWindowMs: number): void {
    const cutoff = this.clock().getTime() - Math.max(maxWindowMs, 3600_000);
    for (const [k, list] of this.buckets) {
      const kept = list.filter(ts => ts > cutoff);
      if (kept.length === 0) this.buckets.delete(k);
      else this.buckets.set(k, kept);
    }
  }

  reset(): void {
    this.buckets.clear();
  }
}
