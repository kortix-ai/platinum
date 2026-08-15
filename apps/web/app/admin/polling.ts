export type PollToken = number;

export interface PollGate {
  begin(key: string, force?: boolean): PollToken | null;
  isCurrent(token: PollToken): boolean;
  finish(token: PollToken): void;
  invalidate(): void;
}

/**
 * Keep one polling hook from parsing overlapping copies of the same response.
 *
 * apiFetch deduplicates identical network GETs, but every caller still receives
 * a cloned Response and parses its own JSON body. A slow request can therefore
 * accumulate one full parse per interval tick even though only one request was
 * sent. This gate sits above apiJSON, so skipped ticks allocate nothing.
 */
export function createPollGate(
  visibilityState: () => string = () =>
    typeof document === 'undefined' ? 'visible' : document.visibilityState,
): PollGate {
  let generation = 0;
  let active: { key: string; token: PollToken } | null = null;

  return {
    begin(key, force = false) {
      if (active?.key === key) return null;
      if (!force && visibilityState() === 'hidden') return null;
      const token = ++generation;
      active = { key, token };
      return token;
    },

    isCurrent(token) {
      return active?.token === token;
    },

    finish(token) {
      if (active?.token === token) active = null;
    },

    invalidate() {
      generation++;
      active = null;
    },
  };
}
