/**
 * What the edge holds for WebSockets, per sandbox and per process.
 *
 * A preview WebSocket costs the edge memory only for what it is holding:
 * a guest message being assembled, client bytes the guest has not read yet,
 * and a message waiting in the client's send buffer (guestWebSocket.ts charges
 * each). Every one of those is bounded per socket, but sockets are not bounded
 * in number by memory, so one sandbox with enough open sockets could hold as
 * much as it liked: the edge runs without MemoryMax and with the same OOM score
 * as the VMs on the host.
 *
 * So the bytes are budgeted. A socket that would grow its sandbox past the
 * per-sandbox budget, or the process past its budget, is closed with 1013; no
 * other socket is touched, and nothing waits (a queue is state a flood fills).
 *
 * Defaults: 512 MiB per sandbox, 4 GiB per process (PT_EDGE_WS_BUDGET_PER_SANDBOX_BYTES,
 * PT_EDGE_WS_BUDGET_BYTES), each socket still capped at one 128 MiB guest message.
 * A healthy socket holds ~0: messages pass straight through, and a socket
 * only holds bytes while one side is slower than the other.
 *
 * Cost: a sandbox serving large messages to many slow readers at once (64
 * viewers each 8 MiB behind) reaches its budget and its next growing socket is
 * closed. Eight sandboxes each at their budget fill the process, after which
 * a growing socket of any sandbox is closed; the refusal log line names it.
 */
export const WS_BUDGET_DEFAULT_PER_SANDBOX_BYTES = 512 * 1024 * 1024;
export const WS_BUDGET_DEFAULT_BYTES = 4 * 1024 * 1024 * 1024;
/** Upper bound on either knob: a typo must not remove the budget. */
export const WS_BUDGET_CEILING_BYTES = 64 * 1024 * 1024 * 1024;

export type WsBudgetLimits = { maxBytes: number; maxPerSandboxBytes: number };

function parseBytes(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const v = Math.floor(Number(raw));
  if (!Number.isSafeInteger(v) || v < 1) return fallback;
  return Math.min(v, WS_BUDGET_CEILING_BYTES);
}

export function wsBudgetLimitsFromEnv(env: Record<string, string | undefined>): WsBudgetLimits {
  const maxBytes = parseBytes(env.PT_EDGE_WS_BUDGET_BYTES, WS_BUDGET_DEFAULT_BYTES);
  const maxPerSandboxBytes = Math.min(maxBytes, parseBytes(env.PT_EDGE_WS_BUDGET_PER_SANDBOX_BYTES, WS_BUDGET_DEFAULT_PER_SANDBOX_BYTES));
  return { maxBytes, maxPerSandboxBytes };
}

export type WsBudgetDiagnostics = {
  heldBytes: number;
  sandboxes: number;
  busiestSandboxBytes: number;
  refused: number;
  refusedSandbox: number;
  maxBytes: number;
  maxPerSandboxBytes: number;
};

export type WsBudget = {
  /** Charge `bytes` to `sandboxKey`; false (and nothing charged) when either budget would be exceeded. */
  take(sandboxKey: string, bytes: number): boolean;
  /** Release bytes taken earlier. */
  give(sandboxKey: string, bytes: number): void;
  diagnostics(): WsBudgetDiagnostics;
};

export type WsBudgetRefusal = { scope: 'process' | 'sandbox'; sandboxKey: string; diagnostics: WsBudgetDiagnostics };

/** At most one line per `intervalMs`, with totals, so a flood is visible without a line per refusal. */
export function rateLimitedBudgetLog(
  log: (line: string) => void = console.warn,
  intervalMs = 10_000,
  now: () => number = Date.now,
  tag = '[edge-ws]',
): (refusal: WsBudgetRefusal) => void {
  let last = -Infinity;
  let suppressed = 0;
  return ({ scope, sandboxKey, diagnostics: d }) => {
    const t = now();
    if (t - last < intervalMs) { suppressed++; return; }
    last = t;
    const also = suppressed ? ` (+${suppressed} since the last line)` : '';
    suppressed = 0;
    log(`${tag} memory budget refused at the ${scope} cap for ${sandboxKey || '?'}${also}: refused=${d.refused} refused_sandbox=${d.refusedSandbox} ` +
      `held=${d.heldBytes}/${d.maxBytes} busiest_sandbox=${d.busiestSandboxBytes}/${d.maxPerSandboxBytes}`);
  };
}

export function createWsBudget(limits: WsBudgetLimits, onRefused?: (r: WsBudgetRefusal) => void): WsBudget {
  const { maxBytes, maxPerSandboxBytes } = limits;
  let held = 0;
  let refused = 0;
  let refusedSandbox = 0;
  // Only sandboxes holding bytes are present.
  const per = new Map<string, number>();
  const diagnostics = (): WsBudgetDiagnostics => {
    let busiest = 0;
    for (const n of per.values()) if (n > busiest) busiest = n;
    return { heldBytes: held, sandboxes: per.size, busiestSandboxBytes: busiest, refused, refusedSandbox, maxBytes, maxPerSandboxBytes };
  };
  return {
    take(key, bytes) {
      if (!(bytes > 0)) return true;
      const mine = per.get(key) ?? 0;
      const scope = mine + bytes > maxPerSandboxBytes ? 'sandbox' : held + bytes > maxBytes ? 'process' : null;
      if (scope) {
        refused++;
        if (scope === 'sandbox') refusedSandbox++;
        onRefused?.({ scope, sandboxKey: key, diagnostics: diagnostics() });
        return false;
      }
      held += bytes;
      per.set(key, mine + bytes);
      return true;
    },
    give(key, bytes) {
      if (!(bytes > 0)) return;
      const mine = per.get(key) ?? 0;
      const left = mine - bytes;
      held -= Math.min(bytes, mine);
      if (left <= 0) per.delete(key); else per.set(key, left);
    },
    diagnostics,
  };
}

/** What waits for a slow socket. `queued`: how many bytes that is. */
export type Queue = { queue: Uint8Array[]; queued: number };

const PIECE_BYTES = 64 * 1024;
/** In memory of its own. The slice() of a `Buffer` would be a view. */
const copy = (bytes: Uint8Array, from = 0, to = bytes.byteLength): Uint8Array => Uint8Array.prototype.slice.call(bytes, from, to);
/**
 * What waits is charged, so no more than twice that may be held for it. It is
 * kept in buffers of up to 64 KiB: a large message is cut up, small ones share
 * one that has room for as much again. Queued as it came, an 8 MiB frame would be
 * held whole until its last byte is written, with only that byte still charged,
 * and a message of one byte costs a few hundred.
 */
export function enqueue(to: Queue, bytes: Uint8Array): void {
  const { queue } = to, last = queue.at(-1), has = last?.byteLength ?? 0, all = has + bytes.byteLength;
  to.queued += bytes.byteLength;
  if (!last || all > PIECE_BYTES) {
    for (let at = 0; at < bytes.byteLength; at += PIECE_BYTES) queue.push(copy(bytes, at, at + PIECE_BYTES));
    return;
  }
  let { buffer, byteOffset: at } = last;
  if (at + all > buffer.byteLength) { buffer = new ArrayBuffer(Math.min(PIECE_BYTES, 2 * all)); at = 0; new Uint8Array(buffer).set(last); }
  new Uint8Array(buffer, at + has).set(bytes);
  queue[queue.length - 1] = new Uint8Array(buffer, at, all);
}

/** Writes what waits until the socket takes no more. Returns how much it took. */
export function dequeue(from: Queue, write: (bytes: Uint8Array) => number): number {
  const before = from.queued;
  while (from.queue.length) {
    const head = from.queue[0]!, took = Math.max(write(head), 0);
    from.queued -= took;
    if (took === head.byteLength) { from.queue.shift(); continue; }
    const rest = head.subarray(took);   // only now: a view of each buffer that was taken whole made a slow download cost a fifth more CPU
    from.queue[0] = rest.byteLength < rest.buffer.byteLength / 2 ? copy(rest) : rest;
    break;
  }
  return before - from.queued;
}

const processBudget = createWsBudget(wsBudgetLimitsFromEnv(process.env), rateLimitedBudgetLog());
export const edgeWsBudget: WsBudget = processBudget;
