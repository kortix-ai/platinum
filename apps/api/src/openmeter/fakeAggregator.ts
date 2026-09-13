// A scripted fake OpenMeter, for exporter.int.test.ts only.
//
// This is a TEST HELPER, not production code: it exists to make the exporter's
// transport-failure handling exercisable against something that behaves like a
// real HTTP peer (real sockets, real timing, real header casing) rather than a
// mocked `fetch`. Two things it must get right to be worth trusting:
//
//   1. Batch atomicity. Verified against the pinned OpenMeter release (see
//      exporter.ts): a batch containing ANY invalid event returns 400 and
//      stores NOTHING from that batch — not "stores the valid ones". The
//      default (unscripted) behaviour below reproduces exactly that, so a test
//      of the exporter's per-row bisect is exercising the real shape of the
//      failure, not an invented one.
//   2. Real transport death. `reset` destroys the underlying socket without
//      writing a response and `blackhole` accepts the request and never
//      responds at all — both are genuine transport failures a client can
//      observe, not a scripted status code standing in for one.
//
// Every request is logged (received()/bodies()), independent of whether it was
// ultimately accepted — a bisect test needs to see that a poison batch still
// reached the wire. Separately, an event only becomes fetchable via
// GET /api/v1/events?id= once it was actually accepted: that is what "did it
// arrive" means, and is deliberately a different question from "was it sent".
import http from 'node:http';
import type { Socket } from 'node:net';

export type ScriptedResponse =
  | { kind: '204' }
  | { kind: '400' }
  | { kind: '413' }
  | { kind: '429'; retryAfterSec?: number }
  | { kind: '500' }
  // Accept, but only after a delay. Make the delay small and pair it with a
  // deps.fetch that aborts sooner — a test must never sleep for the real 15s
  // HTTP_TIMEOUT_MS in exporter.ts.
  | { kind: 'timeout'; delayMs?: number }
  // Destroy the socket without writing anything. A genuine transport death,
  // not a status code.
  | { kind: 'reset' }
  // Accept the request (it is logged) and then never respond, ever.
  | { kind: 'blackhole' }
  // Escape hatch for status codes with no dedicated shorthand above (401/403
  // in these tests), and for a caller that wants a specific body/headers.
  | { kind: 'status'; status: number; retryAfterSec?: number; body?: string };

export type ReceivedRequest = Readonly<{
  events: any[];
  contentType: string | null;
  at: number;
}>;

export type FakeAggregatorOptions = {
  /** Reject a batch containing a structurally invalid event with 400 and store
   *  nothing from it, mirroring the pinned release. Default true; only ever
   *  turn it off if a test needs to prove the exporter behaves given a fake
   *  that accepts everything. */
  validate?: boolean;
  /** Default delay for a `{ kind: 'timeout' }` script entry that does not name
   *  its own delayMs. */
  defaultTimeoutDelayMs?: number;
  /** Refuse any request carrying more than this many events with 413.
   *
   * A REAL size limit rather than a one-shot script entry, because the failure
   * that matters is the persistent one: a 413 that recurs for the same bytes
   * is what turns "release the batch and re-claim it" into an unchanged loop,
   * and a queued script entry is consumed after one request so it can never
   * reproduce that. With this set, a batch is refused until the exporter has
   * split it small enough -- which is the whole behaviour under test. */
  maxEvents?: number;
  /** Refuse any request whose body exceeds this many bytes with 413. Models a
   *  single oversized event: no amount of splitting makes it acceptable, so it
   *  must end up quarantined alone while its siblings deliver. */
  maxBytes?: number;
};

export interface FakeAggregator {
  readonly url: string;
  /** Queue one scripted response. Consumed FIFO, one entry per request that
   *  reaches the fake. When the queue is empty, a request gets the default
   *  behaviour: validate (if enabled) and accept. */
  script(entry: ScriptedResponse): void;
  scriptMany(entries: ScriptedResponse[]): void;
  /** Every event from every request that reached the fake, flattened, in
   *  arrival order -- regardless of whether that request was ultimately
   *  accepted or rejected. This is "what did the transport carry", not "what
   *  got stored". */
  received(): any[];
  /** The raw per-request log: parsed event array, content-type, timestamp. */
  bodies(): ReceivedRequest[];
  /** Count of requests that reached the fake's request handler (POST
   *  /api/v1/events), regardless of outcome. */
  requestCount(): number;
  /** What GET /api/v1/events?id= would return for this id: the stored event,
   *  or null if it was never accepted. Mirrors "did it actually arrive". */
  arrived(id: string): any | null;
  close(): Promise<void>;
}

const DEFAULT_TIMEOUT_DELAY_MS = 200;

/** Null when the event is acceptable, else the reason it was rejected. Models
 *  two things verified against the pinned release (see contract.ts):
 *    - `data.quantity` must be a real number (a non-numeric quantity is not
 *      merely ignored, it poisons the batch);
 *    - an explicit `null` under a path the meter groups by (user_id) is
 *      rejected, not treated as "no user" -- contract.ts's buildUsageEvent
 *      therefore OMITS the key rather than nulling it, and this validator is
 *      what makes a test able to construct the poison case realistically. */
function eventError(e: any): string | null {
  if (e === null || typeof e !== 'object') return 'event must be an object';
  if (typeof e.id !== 'string' || e.id === '') return 'event.id must be a non-empty string';
  if (e.data === null || typeof e.data !== 'object') return 'event.data must be an object';
  if (typeof e.data.quantity !== 'number' || !Number.isFinite(e.data.quantity)) {
    return 'event.data.quantity must be a finite number';
  }
  if ('user_id' in e.data && e.data.user_id === null) return 'event.data.user_id must be omitted, not null';
  return null;
}

function writeStatus(res: http.ServerResponse, status: number, body: string, headers: Record<string, string> = {}) {
  try {
    res.writeHead(status, { 'content-type': 'text/plain', ...headers });
    res.end(body);
  } catch { /* the client may already have given up; nothing left to salvage */ }
}

function writeJson(res: http.ServerResponse, status: number, body: unknown) {
  try {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  } catch { /* client gone */ }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function startFakeAggregator(opts: FakeAggregatorOptions = {}): Promise<FakeAggregator> {
  const validate = opts.validate ?? true;
  const defaultTimeoutDelayMs = opts.defaultTimeoutDelayMs ?? DEFAULT_TIMEOUT_DELAY_MS;
  const maxEvents = opts.maxEvents ?? Infinity;
  const maxBytes = opts.maxBytes ?? Infinity;

  const queue: ScriptedResponse[] = [];
  const requestLog: ReceivedRequest[] = [];
  const stored = new Map<string, any>();
  const sockets = new Set<Socket>();

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c as Buffer));
    req.on('end', () => { void handle(req, res, Buffer.concat(chunks).toString('utf8')); });
    req.on('error', () => { /* the client tore the connection down; nothing to respond to */ });
  });
  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
  });

  function storeAll(events: any[]) {
    for (const e of events) {
      if (e && typeof e === 'object' && typeof e.id === 'string') stored.set(e.id, e);
    }
  }

  async function respondScripted(req: http.IncomingMessage, res: http.ServerResponse, script: ScriptedResponse, events: any[]) {
    switch (script.kind) {
      case '204':
        storeAll(events);
        writeStatus(res, 204, '');
        return;
      case '400':
        writeStatus(res, 400, 'bad request (scripted)');
        return;
      case '413':
        writeStatus(res, 413, 'payload too large (scripted)');
        return;
      case '429': {
        const headers: Record<string, string> = script.retryAfterSec !== undefined ? { 'retry-after': String(script.retryAfterSec) } : {};
        writeStatus(res, 429, 'too many requests (scripted)', headers);
        return;
      }
      case '500':
        writeStatus(res, 500, 'internal error (scripted)');
        return;
      case 'status': {
        const headers: Record<string, string> = script.retryAfterSec !== undefined ? { 'retry-after': String(script.retryAfterSec) } : {};
        writeStatus(res, script.status, script.body ?? 'scripted', headers);
        return;
      }
      case 'timeout':
        await sleep(script.delayMs ?? defaultTimeoutDelayMs);
        // The caller has almost certainly given up (that is the point of this
        // script) -- writeStatus swallows the "socket already gone" case.
        storeAll(events);
        writeStatus(res, 204, '');
        return;
      case 'reset': {
        const sock = req.socket as any;
        try { (typeof sock.resetAndDestroy === 'function' ? sock.resetAndDestroy() : sock.destroy()); } catch { /* already gone */ }
        return;
      }
      case 'blackhole':
        return; // accepted (already logged below), never answered
    }
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse, body: string) {
    const u = new URL(req.url ?? '/', 'http://fake-openmeter.local');

    if (req.method === 'GET' && u.pathname === '/api/v1/events') {
      const id = u.searchParams.get('id');
      const found = id ? stored.get(id) : undefined;
      writeJson(res, 200, found ? [found] : []);
      return;
    }

    if (req.method !== 'POST' || u.pathname !== '/api/v1/events') {
      writeJson(res, 404, { error: 'not found' });
      return;
    }

    let parsed: any;
    let malformed = false;
    try { parsed = body ? JSON.parse(body) : null; } catch { malformed = true; parsed = null; }
    const events: any[] = malformed ? [] : Array.isArray(parsed) ? parsed : parsed !== null ? [parsed] : [];
    requestLog.push({ events, contentType: (req.headers['content-type'] as string) ?? null, at: Date.now() });

    const script = queue.shift();
    if (script) { await respondScripted(req, res, script, events); return; }

    if (malformed) { writeStatus(res, 400, 'invalid json'); return; }
    // Size limits are checked BEFORE validation, matching a real peer: a body
    // that is refused for its size is never parsed far enough to be judged on
    // its content.
    if (events.length > maxEvents) {
      writeStatus(res, 413, `payload too large: ${events.length} events exceeds ${maxEvents}`);
      return;
    }
    if (Buffer.byteLength(body, 'utf8') > maxBytes) {
      writeStatus(res, 413, `payload too large: ${Buffer.byteLength(body, 'utf8')} bytes exceeds ${maxBytes}`);
      return;
    }
    if (validate) {
      const bad = events.map(eventError).find((e) => e !== null);
      if (bad) { writeStatus(res, 400, `invalid event: ${bad}`); return; }
    }
    storeAll(events);
    writeStatus(res, 204, '');
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const url = `http://127.0.0.1:${port}`;

  return {
    url,
    script(entry) { queue.push(entry); },
    scriptMany(entries) { queue.push(...entries); },
    received() { return requestLog.flatMap((r) => r.events); },
    bodies() { return requestLog.slice(); },
    requestCount() { return requestLog.length; },
    arrived(id) { return stored.get(id) ?? null; },
    async close() {
      for (const s of sockets) { try { s.destroy(); } catch { /* already gone */ } }
      await new Promise<void>((resolve) => {
        const forceTimer = setTimeout(() => {
          for (const s of sockets) { try { s.destroy(); } catch { /* already gone */ } }
        }, 1000);
        server.close(() => { clearTimeout(forceTimer); resolve(); });
      });
    },
  };
}
