// Per-runtime, best-effort coalescing of identical COMPLETE header values.
// This is not a request counter. No hashing, parsing, timers or header copies.
export const USER_AGENT_CACHE_ENTRIES = 1024;
export const USER_AGENT_CACHE_BYTES = 256 * 1024;
export const USER_AGENT_CACHE_TTL_MS = 60_000;

export class RecentUserAgents {
  private readonly observed = new Map<string, number>();
  private bytes = 0;

  claim(userAgent: string, now = Date.now()): boolean {
    const previous = this.observed.get(userAgent);
    if (previous !== undefined) {
      if (now - previous < USER_AGENT_CACHE_TTL_MS) return false;
      this.forget(userAgent);
    }

    // Account conservatively for UTF-16 key storage; the entry cap also bounds
    // Map overhead. Oversized values are sent intact but never cached.
    const bytes = userAgent.length * 2;
    if (bytes > USER_AGENT_CACHE_BYTES) return true;
    while (this.observed.size >= USER_AGENT_CACHE_ENTRIES || this.bytes + bytes > USER_AGENT_CACHE_BYTES) {
      this.forget(this.observed.keys().next().value!);
    }
    this.observed.set(userAgent, now);
    this.bytes += bytes;
    return true;
  }

  forget(userAgent: string): void {
    if (this.observed.delete(userAgent)) this.bytes -= userAgent.length * 2;
  }
}
