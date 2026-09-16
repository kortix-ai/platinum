/**
 * A push-to-Response bridge for Bun's direct ReadableStream.
 *
 * Bun 1.4.2 is required. On 1.3.14 the HTTP sink reported every write as
 * accepted while buffering an arbitrary tail in native memory. In 1.4.2 an
 * awaited direct-controller write/flush stops at the downstream socket's
 * writable edge. The producer-facing queue below adds a small, explicit bound
 * in front of that native edge and tells a raw TCP producer when to pause.
 */

export const DIRECT_RESPONSE_HIGH_WATER_BYTES = 256 * 1024;
export const DIRECT_RESPONSE_MAX_CHUNK_BYTES = 64 * 1024;
export const DIRECT_RESPONSE_BUN_VERSION = '1.4.2';

export function assertDirectResponseRuntime(): void {
  if (Bun.version !== DIRECT_RESPONSE_BUN_VERSION) {
    throw new Error(`Bun ${DIRECT_RESPONSE_BUN_VERSION} is required for bounded HTTP response backpressure; found ${Bun.version}`);
  }
}

export type DirectResponseSnapshot = {
  queuedBytes: number;
  writingBytes: number;
  backpressured: boolean;
  state: 'open' | 'closing' | 'closed' | 'errored' | 'cancelled';
};

export type DirectResponseBridge = {
  readonly stream: ReadableStream<Uint8Array>;
  /** Accept and copy one producer chunk. False means it was accepted; wait before the NEXT chunk. */
  write(chunk: Uint8Array): boolean;
  /** Wait until the producer may submit its next chunk. */
  waitForDrain(): Promise<void>;
  close(): void;
  error(reason: unknown): void;
  cancel(reason: unknown): void;
  snapshot(): DirectResponseSnapshot;
};

type QueueItem = { kind: 'data'; chunk: Uint8Array } | { kind: 'end' } | { kind: 'error'; error: Error };

const activeBridges = new Set<() => DirectResponseSnapshot>();

/** Process-wide transport gauges. Terminal bridges remove themselves before onSettled. */
export function directResponseDiagnostics() {
  let queuedBytes = 0;
  let writingBytes = 0;
  let backpressured = 0;
  for (const read of activeBridges) {
    const snapshot = read();
    queuedBytes += snapshot.queuedBytes;
    writingBytes += snapshot.writingBytes;
    if (snapshot.backpressured) backpressured++;
  }
  return { active: activeBridges.size, backpressured, queuedBytes, writingBytes };
}

const asError = (reason: unknown): Error => reason instanceof Error ? reason : new Error(String(reason));

export function createDirectResponseBridge(opts: {
  highWaterBytes?: number;
  lowWaterBytes?: number;
  maxChunkBytes?: number;
  onBackpressure?: (paused: boolean) => void;
  onCancel?: (reason: unknown) => void;
  onSettled?: () => void;
} = {}): DirectResponseBridge {
  const highWaterBytes = Number.isFinite(opts.highWaterBytes) && (opts.highWaterBytes ?? 0) > 0
    ? Math.floor(opts.highWaterBytes!) : DIRECT_RESPONSE_HIGH_WATER_BYTES;
  const lowWaterBytes = Number.isFinite(opts.lowWaterBytes) && (opts.lowWaterBytes ?? -1) >= 0
    ? Math.min(highWaterBytes, Math.floor(opts.lowWaterBytes!)) : Math.floor(highWaterBytes / 2);
  const maxChunkBytes = Number.isFinite(opts.maxChunkBytes) && (opts.maxChunkBytes ?? 0) > 0
    ? Math.min(highWaterBytes, Math.floor(opts.maxChunkBytes!)) : Math.min(highWaterBytes, DIRECT_RESPONSE_MAX_CHUNK_BYTES);

  const queue: QueueItem[] = [];
  let queuedBytes = 0;
  let writingBytes = 0;
  let backpressured = false;
  let state: DirectResponseSnapshot['state'] = 'open';
  let wake: (() => void) | null = null;
  let settled = false;
  let drainPromise: Promise<void> | null = null;
  let resolveDrain: (() => void) | null = null;
  let rejectDrain: ((error: Error) => void) | null = null;
  let terminalError: Error | null = null;
  let sourceAbortNotified = false;

  const snapshot = (): DirectResponseSnapshot => ({ queuedBytes, writingBytes, backpressured, state });

  const settle = () => {
    if (settled) return;
    settled = true;
    activeBridges.delete(snapshot);
    opts.onSettled?.();
  };
  const setBackpressure = (next: boolean) => {
    if (backpressured === next) return;
    backpressured = next;
    opts.onBackpressure?.(next);
    if (!next && resolveDrain) {
      const resolve = resolveDrain;
      drainPromise = null; resolveDrain = null; rejectDrain = null;
      resolve();
    }
  };
  const notify = () => { const fn = wake; wake = null; fn?.(); };
  const next = async (): Promise<QueueItem> => {
    while (!queue.length) {
      if (terminalError) throw terminalError;
      await new Promise<void>((resolve) => { wake = resolve; });
    }
    const item = queue.shift()!;
    if (item.kind === 'data') {
      queuedBytes -= item.chunk.byteLength;
      if (backpressured && queuedBytes <= lowWaterBytes) setBackpressure(false);
    }
    return item;
  };
  const clearQueued = (reason: unknown) => {
    terminalError = asError(reason);
    queuedBytes = 0;
    queue.length = 0;
    backpressured = false;
    const reject = rejectDrain;
    drainPromise = null; resolveDrain = null; rejectDrain = null;
    reject?.(terminalError);
    notify();
  };
  const notifySourceAbort = (reason: unknown) => {
    if (sourceAbortNotified) return;
    sourceAbortNotified = true;
    opts.onCancel?.(reason);
  };
  const fail = (reason: unknown) => {
    if (state === 'closed' || state === 'errored' || state === 'cancelled') return;
    state = 'errored';
    clearQueued(reason);
    notifySourceAbort(reason);
    queue.push({ kind: 'error', error: terminalError! });
    notify();
  };
  const cancel = (reason: unknown) => {
    if (state === 'closed' || state === 'cancelled') { settle(); return; }
    state = 'cancelled';
    clearQueued(reason);
    notifySourceAbort(reason);
    settle();
  };

  const stream = new ReadableStream<Uint8Array>({
    type: 'direct',
    async pull(controller: ReadableStreamDirectController) {
      try {
        for (;;) {
          const item = await next();
          if (item.kind === 'end') {
            await controller.end();
            state = 'closed';
            settle();
            return;
          }
          if (item.kind === 'error') {
            settle();
            // Rejecting pull aborts both a JS reader and Bun's native HTTP sink.
            // `controller.close(error)` is a clean EOF after a partial write on
            // Bun 1.4.2 and would hide truncated upstream bodies.
            throw item.error;
          }
          writingBytes = item.chunk.byteLength;
          await controller.write(item.chunk);
          // `true` is supported by Bun even though bun-types 1.3.x omitted the
          // wait argument. On Bun 1.4.2 it waits for the native HTTP sink's
          // writable edge; the stalled-client regression test enforces that.
          await (controller.flush as (wait?: boolean) => number | Promise<number>)(true);
          writingBytes = 0;
        }
      } catch (error) {
        writingBytes = 0;
        if (state === 'errored') {
          settle();
          throw terminalError ?? error;
        }
        cancel(error);
      }
    },
    cancel,
  } as Bun.DirectUnderlyingSource<Uint8Array>);
  activeBridges.add(snapshot);

  return {
    stream,
    write(chunk) {
      if (state !== 'open') return false;
      if (!(chunk instanceof Uint8Array) || chunk.byteLength === 0) return !backpressured;
      if (backpressured) {
        throw new Error('direct response producer wrote again before waitForDrain resolved');
      }
      if (chunk.byteLength > maxChunkBytes) {
        throw new RangeError(`direct response chunk ${chunk.byteLength} exceeds ${maxChunkBytes} byte maximum`);
      }
      // Own an exact-size backing store. A subarray of a large TCP/file buffer
      // would otherwise retain that whole allocation while only 64 KiB counts
      // toward this queue's explicit byte envelope.
      const owned = chunk.slice();
      queue.push({ kind: 'data', chunk: owned });
      queuedBytes += chunk.byteLength;
      if (queuedBytes >= highWaterBytes) setBackpressure(true);
      notify();
      return !backpressured;
    },
    waitForDrain() {
      if (state !== 'open') return Promise.reject(new Error(`direct response is ${state}`));
      if (!backpressured) return Promise.resolve();
      if (!drainPromise) {
        drainPromise = new Promise<void>((resolve, reject) => { resolveDrain = resolve; rejectDrain = reject; });
      }
      return drainPromise;
    },
    close() {
      if (state !== 'open') return;
      state = 'closing';
      queue.push({ kind: 'end' });
      notify();
    },
    error: fail,
    cancel,
    snapshot,
  };
}
