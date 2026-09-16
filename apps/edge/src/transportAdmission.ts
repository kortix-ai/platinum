import { currentTransportFrontOwner } from './transportFrontContext';

/**
 * Process-wide admission for raw guest HTTP response transports.
 *
 * A slot represents the response until Bun's native direct stream settles, not
 * merely until headers are returned. This bounds the bridge, socket, parser,
 * and native HTTP response tail per edge process.
 */
const positive = (name: string, fallback: number): number => {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
};

export const EDGE_TRANSPORT_MAX_ACTIVE = positive('PT_EDGE_TRANSPORT_MAX_ACTIVE', 64);
export const EDGE_TRANSPORT_MAX_WAITERS = positive('PT_EDGE_TRANSPORT_MAX_WAITERS', 256);
export const EDGE_TRANSPORT_WAIT_MS = positive('PT_EDGE_TRANSPORT_WAIT_MS', 15_000);

export class EdgeTransportExhausted extends Error {
  constructor() {
    super('edge transport overloaded');
  }
}

export type EdgeTransportDiagnostics = {
  active: number;
  waiters: number;
  maxActive: number;
  maxWaiters: number;
};

type Waiter = {
  resolve: (release: () => void) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort: () => void;
};

type TransportAdmissionOptions = {
  maxActive: number;
  maxWaiters: number;
  waitMs: number;
};

export type EdgeTransportAdmission = {
  acquire(signal?: AbortSignal): Promise<() => void>;
  diagnostics(): EdgeTransportDiagnostics;
  resetForTests(): void;
};

const abortError = (): Error => Object.assign(new Error('edge transport aborted'), { name: 'AbortError' });

/** Exported for small deterministic admission tests; production uses the singleton below. */
export function createEdgeTransportAdmission(options: TransportAdmissionOptions): EdgeTransportAdmission {
  const { maxActive, maxWaiters, waitMs } = options;
  let active = 0;
  const waiters: Waiter[] = [];

  const remove = (waiter: Waiter) => {
    const index = waiters.indexOf(waiter);
    if (index < 0) return false;
    waiters.splice(index, 1);
    clearTimeout(waiter.timer);
    waiter.signal?.removeEventListener('abort', waiter.onAbort);
    return true;
  };

  const grant = (): (() => void) => {
    active++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      active--;
      drain();
    };
  };

  const drain = () => {
    while (waiters.length > 0 && active < maxActive) {
      const waiter = waiters.shift()!;
      clearTimeout(waiter.timer);
      waiter.signal?.removeEventListener('abort', waiter.onAbort);
      waiter.resolve(grant());
    }
  };

  const acquire = (signal?: AbortSignal): Promise<() => void> => {
    if (signal?.aborted) return Promise.reject(abortError());
    if (waiters.length === 0 && active < maxActive) return Promise.resolve(grant());
    if (waiters.length >= maxWaiters) return Promise.reject(new EdgeTransportExhausted());

    return new Promise((resolve, reject) => {
      let waiter!: Waiter;
      const rejectAndDrain = (reason: Error) => {
        if (!remove(waiter)) return;
        reject(reason);
        drain();
      };
      waiter = {
        resolve,
        reject,
        timer: setTimeout(() => rejectAndDrain(new EdgeTransportExhausted()), waitMs),
        signal,
        onAbort: () => rejectAndDrain(abortError()),
      };
      signal?.addEventListener('abort', waiter.onAbort, { once: true });
      waiters.push(waiter);
      // Abort can race between the initial check and listener registration.
      if (signal?.aborted) waiter.onAbort();
    });
  };

  return {
    acquire,
    diagnostics: () => ({ active, waiters: waiters.length, maxActive, maxWaiters }),
    resetForTests: () => {
      for (const waiter of waiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.signal?.removeEventListener('abort', waiter.onAbort);
        waiter.reject(new EdgeTransportExhausted());
      }
      active = 0;
    },
  };
}

const processAdmission = createEdgeTransportAdmission({
  maxActive: EDGE_TRANSPORT_MAX_ACTIVE,
  maxWaiters: EDGE_TRANSPORT_MAX_WAITERS,
  waitMs: EDGE_TRANSPORT_WAIT_MS,
});

export const acquireEdgeTransport = async (signal?: AbortSignal): Promise<() => void> => {
  const owner = currentTransportFrontOwner();
  const rawRelease = await processAdmission.acquire(signal);
  if (owner?.markBodyTransfer() === false) {
    rawRelease();
    throw new EdgeTransportExhausted();
  }
  return () => owner ? owner.settleBodyTransfer(rawRelease) : rawRelease();
};
export const edgeTransportDiagnostics = processAdmission.diagnostics;
export const _resetEdgeTransportForTests = processAdmission.resetForTests;
