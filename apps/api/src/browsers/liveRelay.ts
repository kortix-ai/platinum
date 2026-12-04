// The control plane's side of live links and the handoff lock (browsers/live.ts): the preview
// gateway (sandboxProxy.ts) relays every preview WebSocket message by message, so a live link's
// connection is filtered here and an agent's CDP connection is held here, with no hop added.
//
//   liveUpgrade     a preview upgrade whose `?t=` is a live token: checked (signature, expiry,
//                   browser and org, generation, revocation, handoff), then sent on as a plain
//                   preview upgrade with a preview token of this process's own, which never
//                   reaches the client. Anything else: null, and the gateway goes on as before.
//   tagCdpSocket    marks the socket: a live link's (its scope, its CDP sessions), or, on a
//                   CDP port, an agent's.
//   cdpMessage      each client message: a live link's goes through its scope's filter
//                   (liveScope.ts POLICIES); an agent's through the handoff gate while one is
//                   active on its browser. Everything else is untouched (returns false).
//                   A live link is never gated, whichever it is: the handoff's own, or any
//                   other control link (the dashboard's viewer holds one). The gate holds the
//                   connections that came in with a preview token for the CDP port: the agent's.
//   wrapClient      what the edge leg delivers the guest's messages to: for a live link, the
//                   filter's event pass (it records which session is on which page); for an
//                   agent's, while a handoff is active, liveScope.ts gateEvent (Network and
//                   Fetch events lose what the person sends and receives; under block "all"
//                   everything but the events that keep the agent's page state whole goes, and
//                   the relay acks the screencast frames it drops).
//
// A live link's connection discovers targets itself: the relay sends Target.setDiscoverTargets
// on it (an id of its own, negative, whose answer it keeps) and holds the client's messages until
// Chromium has answered, so every move of a tab (a page script, a history step, a typed URL on
// the new tab page) is reported and re-judged whether or not the client asked for discovery. The
// client sees discovery events only once it turns discovery on itself, as from Chromium.
//
// Every decision on a message, either way, is made on the object JSON.parse reads from it
// (liveScope.ts parseMessage), never on its text: a JSON escape (\u0073 for s, \u002e for a dot)
// spells the same method or key, and must never change what is decided.
//
// The lock holds only connections that come through a control plane. A host's edge serves its
// :80 to any peer unless EDGE_PEER_GATE=enforce (apps/edge/src/peerGate.ts), and a preview
// token for the CDP port sent straight to the host would skip this module.
//
// Every process learns of a handoff from region_state: the one that starts or ends it at once,
// every other one within a second (POLL_MS), from a poll that runs only while this process holds
// a CDP connection. A connection opened while the poll is stale waits for one read first.
// Revoked links are closed by the same poll on every process (at once on the one that revoked).

import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { parseSandboxHost } from '../../../edge/src/sandboxHost';
import { mintExposedPortUrl } from '../api/sandboxes';
import { forwardSandboxProxyMessage, type SandboxProxyWSData } from '../sandboxProxy';
import { BROWSER_PORT } from './image';
import { browsers } from './schema';
import {
  activeHandoffs, endHandoff, expireHandoff, handoffKey, isLiveToken, onHandoffChange, readLiveToken, revocationKey,
  type HandoffRecord, type HandoffResult, type LiveClaims,
} from './live';
import {
  filter, gateCommand, judgeEvent, parseMessage, POLICIES, screencastFrame, sessionShows, stripAnswer, type FilterState, type LiveMode,
} from './liveScope';

const POLL_MS = 1000;
/** After a tab was last seen on a page a link does not show, how long its frames and stills stay
 *  held: they arrive after discovery reports the move back, and may still be of the hidden page. */
let holdMs = 300;
/** After a tab returns from a hidden page, its stills also wait for its first shown screencast frame
 *  (a still taken before that may still hold the hidden page's pixels), for at most this long. */
const FRAME_WAIT_MS = 1000;
/** A pending still's key: its CDP session and the client's id (Chromium takes duplicate ids). */
const stillKey = (sessionId: unknown, id: unknown) => `${typeof sessionId === 'string' ? sessionId : ''} ${String(id)}`;
/** Commands whose answer is a picture or a copy of the page. */
const IMAGE_METHODS = new Set(['Page.captureScreenshot', 'Page.printToPDF', 'Page.captureSnapshot', 'DOMSnapshot.captureSnapshot']);
/** How long a live link waits for its own target discovery before it closes. */
let discoveryStartMs = 10_000;
/** A poll older than this is not trusted for a new connection: it reads again first. */
const FRESH_MS = 2500;
const CONNECT_READ_TIMEOUT_MS = 2000;

type Ws = import('bun').ServerWebSocket<SandboxProxyWSData>;
type TargetInfo = { targetId: string; type?: string; url?: string; [k: string]: unknown };
type LiveState = {
  link: LiveClaims; sessions: Map<string, { targetId?: string; type?: string; url?: string }>; st: FilterState;
  /** Target discovery is on for this connection (the relay's own Target.setDiscoverTargets answered). */
  ready: boolean;
  /** Client messages that came before that answer, in order. */
  held: string[];
  /** Every target as discovery last reported it, for a client that turns discovery on later. */
  infos: Map<string, TargetInfo>;
  /** The client asked for discovery events (Target.setDiscoverTargets, answered here). */
  clientDiscovers: boolean;
  /** The id of the relay's own Target.setDiscoverTargets, and its deadline. */
  discoverId?: number;
  discoverTimer?: ReturnType<typeof setTimeout>;
  /** Image commands sent on (Page.captureScreenshot and the like): stillKey(session, id) -> CDP session. */
  stills: Map<string, string>;
  /** Targets last seen on a page this link does not show, and until when their pictures are held. */
  heldUntil: Map<string, number>;
  /** Targets back from a hidden page whose stills wait for a first shown frame, until this deadline. */
  frameWait: Map<string, number>;
};
/** Commands the relay sends on a connection itself (negative ids, whose answers it keeps), and,
 *  on an agent's, the commands it let through during a block "all" handoff, sent on under ids of
 *  the relay's own (negative, from the same counter) and mapped back to the agent's on answer. */
type Own = { next: number; pending: Set<number>; remap: Map<number, unknown> };
type CdpTag = { live?: LiveState; agent?: true; own: Own };
const tagOf = (ws: Ws) => (ws.data as SandboxProxyWSData & { cdp?: CdpTag }).cdp;

// ── what this process knows ─────────────────────────────────────────────────

/** Active handoffs by sandbox. */
const gates = new Map<string, HandoffRecord>();
/** Open CDP connections on this process: live links' and agents'. */
const sockets = new Set<Ws>();
let lastPoll = 0;
let polling: Promise<void> | null = null;
let timer: ReturnType<typeof setInterval> | null = null;

const send = (ws: Ws, m: object) => { try { ws.send(JSON.stringify(m)); } catch { /* closed */ } };
const closeWs = (ws: Ws, code: number, reason: string) => { sockets.delete(ws); try { ws.close(code, reason); } catch { /* closed */ } };
const handoffInfo = (r: HandoffRecord | undefined) =>
  r ? { id: r.id, block: r.block, instructions: r.instructions, started_at: r.started_at, expires_at: r.expires_at } : null;

function started(r: HandoffRecord) {
  const had = gates.get(r.sandbox_id)?.id === r.id;
  gates.set(r.sandbox_id, r);
  if (had) return;
  for (const ws of sockets) if (ws.data.sbxId === r.sandbox_id && tagOf(ws)?.live) send(ws, { method: 'Platinum.handoffStarted', params: handoffInfo(r) });
}

function ended(r: HandoffRecord) {
  if (gates.get(r.sandbox_id)?.id === r.id) gates.delete(r.sandbox_id);
  for (const ws of [...sockets]) {
    const live = tagOf(ws)?.live;
    if (ws.data.sbxId !== r.sandbox_id || !live) continue;
    send(ws, { method: 'Platinum.handoffEnded', params: { id: r.id, status: r.status, note: r.note } });
    // The handoff's own link controlled the browser for the handoff only.
    if (live.link.h === r.id) closeWs(ws, 1000, `handoff ${r.status}`);
  }
}

function revoked(sandboxId: string, linkId: string) {
  for (const ws of [...sockets]) {
    const live = tagOf(ws)?.live;
    if (live && ws.data.sbxId === sandboxId && live.link.k === linkId) closeWs(ws, 1008, 'live link revoked');
  }
}
onHandoffChange({ started, ended, revoked });

async function poll(): Promise<void> {
  const seen = new Set<string>();
  for (const r of await activeHandoffs()) {
    if (r.expires_at < new Date().toISOString()) { await expireHandoff(r.sandbox_id).catch(() => null); continue; }
    seen.add(r.sandbox_id);
    started(r);
  }
  // Ended on another process: its row is read once, for the event the pages get. One that
  // reads active was started after the list above was read: it stays.
  for (const [sid, r] of [...gates]) {
    if (seen.has(sid)) continue;
    const rows = await db.execute(sql`SELECT value FROM region_state WHERE key = ${handoffKey(sid)}`) as any[];
    const cur = rows[0]?.value as HandoffRecord | undefined;
    if (cur?.id === r.id && cur.status === 'active' && cur.expires_at >= new Date().toISOString()) continue;
    ended(cur?.id === r.id && cur.status !== 'active' ? cur : { ...r, status: 'timeout', ended_at: new Date().toISOString() });
  }
  // Revoked on another process.
  const keys = new Map<string, Ws[]>();
  for (const ws of sockets) {
    const live = tagOf(ws)?.live;
    if (!live) continue;
    const k = revocationKey(live.link.b, live.link.k);
    keys.set(k, [...(keys.get(k) ?? []), ws]);
  }
  if (keys.size) {
    const rows = await db.execute(sql`SELECT token FROM token_revocations WHERE token IN (${sql.join([...keys.keys()].map((k) => sql`${k}`), sql`, `)})`) as any[];
    for (const { token } of rows) for (const ws of keys.get(token) ?? []) closeWs(ws, 1008, 'live link revoked');
  }
  lastPoll = Date.now();
}

let pollingOn = true;
/** One poll at a time; a failed one leaves what was known (and is logged). */
function pollOnce(): Promise<void> {
  if (!pollingOn) return Promise.resolve();
  polling ??= poll().catch((e) => { console.warn('[browsers] live: handoff poll failed:', (e as Error).message); })
    .finally(() => { polling = null; });
  return polling;
}

function track(ws: Ws) {
  sockets.add(ws);
  if (timer) return;
  timer = setInterval(() => {
    for (const s of sockets) if (s.readyState >= 2) sockets.delete(s);
    if (!sockets.size) { clearInterval(timer!); timer = null; return; }
    void pollOnce();
  }, POLL_MS);
  timer.unref?.();
}

/** Before a CDP connection opens: what this process knows of handoffs is at most FRESH_MS old.
 *  A database that does not answer lets the connection through (logged): the lock is the
 *  owner's own tool, and refusing every CDP connection on a database blip would be an outage. */
async function ensureFresh(): Promise<void> {
  if (Date.now() - lastPoll < FRESH_MS) return;
  await Promise.race([pollOnce(), new Promise((r) => setTimeout(r, CONNECT_READ_TIMEOUT_MS))]);
}

// ── the upgrade ─────────────────────────────────────────────────────────────

const refused = (reason: string, status = 404) => new Response('Live link refused', {
  status, headers: { 'x-pt-edge-verdict': `live-${reason}`, 'cache-control': 'no-store' },
});

/**
 * A preview upgrade carrying a live token: the request to send on instead (same host and path,
 * this process's preview token in `?t=`), with the link; or the refusal. Null for any other
 * request. Every refusal is a 404 that names its reason only in x-pt-edge-verdict.
 */
export async function liveUpgrade(req: Request): Promise<{ req: Request; link: LiveClaims } | Response | null> {
  const url = new URL(req.url);
  const token = url.searchParams.get('t');
  if (!isLiveToken(token)) return null;
  const host = parseSandboxHost(req.headers.get('host') ?? '');
  const link = readLiveToken(token);
  if (!link || !host) return refused('bad-token');
  if (host.port !== BROWSER_PORT || host.shortId !== link.s.replace(/^sbx_/, '').toLowerCase()) return refused('wrong-host');
  try {
    const [row] = await db.select({ id: browsers.id }).from(browsers)
      .where(and(eq(browsers.id, link.b), eq(browsers.orgId, link.o), eq(browsers.sandboxId, link.s), isNull(browsers.deletedAt))).limit(1);
    if (!row) return refused('no-browser');
    const rev = await db.execute(sql`SELECT 1 FROM token_revocations WHERE token = ${revocationKey(link.b, link.k)} LIMIT 1`) as any[];
    if (rev.length) return refused('revoked');
    if (link.h) {
      await ensureFresh();
      if (gates.get(link.s)?.id !== link.h) return refused('handoff-ended');
    }
    // Rotate moves the port's generation: every link minted before it is gone with it.
    const minted = await mintExposedPortUrl(link.s, BROWSER_PORT, 60);
    if (!minted) return refused('port-not-exposed');
    const inner = new URL(minted.url).searchParams.get('t')!;
    const g = JSON.parse(Buffer.from(inner.split('.')[0]!, 'base64url').toString('utf8')).g ?? 0;
    if (g !== link.g) return refused('rotated');
    url.searchParams.set('t', inner);
    const headers = new Headers(req.headers);
    for (const h of ['x-pt-token', 'x-pt-preview-token', 'x-daytona-preview-token']) headers.delete(h);
    return { req: new Request(url.toString(), { method: req.method, headers }), link };
  } catch (e) {
    console.warn('[browsers] live: link check failed:', (e as Error).message);
    return refused('unavailable', 503);
  }
}

/** Marks an upgraded socket's data before its edge leg is prepared. Async: an agent's waits for
 *  a fresh read of the handoffs (ensureFresh). */
export async function tagCdpSocket(data: SandboxProxyWSData, link?: LiveClaims): Promise<void> {
  const d = data as SandboxProxyWSData & { cdp?: CdpTag; wrapClient?: (ws: Ws) => unknown };
  if (link) {
    const sessions = new Map();
    const live: LiveState = {
      link, sessions, st: filter.newState(sessions), ready: false, held: [], infos: new Map(), clientDiscovers: false,
      stills: new Map(), heldUntil: new Map(), frameWait: new Map(),
    };
    const own: Own = { next: -1, pending: new Set(), remap: new Map() };
    d.cdp = { live, own };
    d.wrapClient = (ws) => {
      track(ws);
      startDiscovery(ws, live, own);
      return liveClient(ws, live, own);
    };
    return;
  }
  if (data.previewPort !== BROWSER_PORT) return;
  const own: Own = { next: -1, pending: new Set(), remap: new Map() };
  d.cdp = { agent: true, own };
  d.wrapClient = (ws) => { track(ws); return agentClient(ws, own); };
  await ensureFresh();
}

/** Sends a command of the relay's own on the guest leg; its answer never reaches the client. */
function sendOwn(ws: Ws, own: Own, method: string, params: object, sessionId?: string): number {
  const id = own.next--;
  own.pending.add(id);
  forwardSandboxProxyMessage(ws, JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  return id;
}
/** The answer (parsed) to one of the relay's own commands, taken off the stream: its id, or null. */
function ownAnswer(own: Own, m: any): number | null {
  if (!own.pending.size || m === undefined || m.method !== undefined || !Number.isSafeInteger(m.id)) return null;
  return own.pending.delete(m.id) ? m.id : null;
}
/** block "all": an agent command the gate let through goes on under a fresh id of the relay's,
 *  so its answer cannot be mistaken for one to a command sent before the handoff that reused the
 *  agent's id; the answer gets the agent's id back (remapped). */
function remapped(own: Own, forwarded: string): string {
  const m = parseMessage(forwarded);
  if (!m) return forwarded;
  const id = own.next--;
  if (own.remap.size >= 4096) own.remap.delete(own.remap.keys().next().value!);
  own.remap.set(id, m.id);
  return JSON.stringify({ ...m, id });
}
/** The answer (parsed) to a command sent on under a relay id: the agent's id restored, or null. */
function remappedAnswer(own: Own, m: any): any {
  if (!own.remap.size || m === undefined || m.method !== undefined || !Number.isSafeInteger(m.id) || !own.remap.has(m.id)) return null;
  const id = own.remap.get(m.id);
  own.remap.delete(m.id);
  return { ...m, id };
}
/** block "all": an answer to a command the agent sent before the handoff (a Runtime.evaluate
 *  awaiting a promise, say) resolves with what the page holds now: it is withheld, with an error
 *  the agent's client can retry on, so nothing waits for it forever. */
const withheld = (m: any, gateId: string) => JSON.stringify({
  id: m.id, error: { code: -32000, message: `the answer is withheld: a person has control of this browser (handoff ${gateId}); send the command again once it ends` },
  ...(typeof m.sessionId === 'string' ? { sessionId: m.sessionId } : {}),
});

/** A live link's own discovery session: Target.setDiscoverTargets on its guest connection, once
 *  the edge leg is attached (it is, by the time a microtask runs). The client's messages wait for
 *  the answer; no answer within discoveryStartMs (10 s) closes the link. */
function startDiscovery(ws: Ws, live: LiveState, own: Own) {
  const start = () => {
    live.discoverId = sendOwn(ws, own, 'Target.setDiscoverTargets', { discover: true });
    live.discoverTimer = setTimeout(() => { if (!live.ready) closeWs(ws, 1011, 'live link: the browser did not start target discovery'); }, discoveryStartMs);
    live.discoverTimer.unref?.();
  };
  if (ws.data.upstream?.readyState === WebSocket.OPEN) start(); else queueMicrotask(start);
}

const DISCOVERY_EVENTS = new Set(['Target.targetCreated', 'Target.targetInfoChanged', 'Target.targetDestroyed', 'Target.targetCrashed']);

/** The handoff active on this sandbox now, if any (one past its timeout no longer holds). */
function activeGate(sbxId: string): HandoffRecord | undefined {
  const g = gates.get(sbxId);
  return g && g.expires_at >= new Date().toISOString() ? g : undefined;
}

/** An agent's client: Chromium's messages as they came, but while a handoff is active, through
 *  liveScope.ts gateEvent. A dropped message counts as delivered (1 byte), as on a live link.
 *  Under block "all" a screencast frame (one the agent started before the handoff, or Playwright's
 *  video) is dropped and acked by the relay, so Chromium keeps its stream going for after. The
 *  answers to the relay's own acks never reach the agent, during the handoff or after it. */
function agentClient(ws: Ws, own: Own) {
  return {
    data: ws.data,
    send: (m: string | Uint8Array) => {
      if (typeof m !== 'string') return ws.send(m);
      const gate = activeGate(ws.data.sbxId);
      if (!gate && !own.pending.size && !own.remap.size) return ws.send(m);
      const o = parseMessage(m);
      if (ownAnswer(own, o) !== null) return 1;
      const back = remappedAnswer(own, o);
      if (!gate) return ws.send(back ? JSON.stringify(back) : m);
      if (gate.block === 'all') {
        const frame = screencastFrame(o);
        if (frame) { sendOwn(ws, own, 'Page.screencastFrameAck', { sessionId: frame.frame }, frame.sessionId); return 1; }
        // Only an answer to a command sent on during the handoff (a relay id) passes; any other
        // answer is to one sent before it, whatever id it reuses.
        if (back) return ws.send(stripAnswer(back));
        if (o !== undefined && o.method === undefined && o.id !== undefined) return ws.send(withheld(o, gate.id));
      } else if (back) return ws.send(JSON.stringify(back));
      const out = judgeEvent(o, m, gate.block);
      return out === null ? 1 : ws.send(out);
    },
    close: (code?: number, reason?: string) => ws.close(code, reason),
    getBufferedAmount: () => ws.getBufferedAmount(),
  };
}

/** The client the edge leg delivers to: Chromium's messages through the filter's event pass. A
 *  message it drops counts as delivered (1 byte), so the leg does not take it for a dead client. */
function liveClient(ws: Ws, live: LiveState, own: Own) {
  return {
    data: ws.data,
    send: (m: string | Uint8Array) => {
      if (typeof m !== 'string') return ws.send(m);
      const o = parseMessage(m);
      const mine = ownAnswer(own, o);
      if (mine !== null) {
        if (mine === live.discoverId) discoveryAnswered(ws, live, o);
        return 1;
      }
      // A frame of a page the link does not watch (a tab that moved to Chromium's own page, the DevTools
      // port, or, for a drive link, a loopback or private address), or one that comes within holdMs of
      // its tab last being there, is dropped and acked by the relay, so the stream goes on once the tab
      // is back on a page the link watches.
      const frame = screencastFrame(o);
      if (frame?.sessionId !== undefined) {
        if (!liveShows(live, frame.sessionId)) {
          sendOwn(ws, own, 'Page.screencastFrameAck', { sessionId: frame.frame }, frame.sessionId);
          return 1;
        }
        // A shown frame of a tab back from a hidden page: its stills may go again.
        const tid = live.sessions.get(frame.sessionId)?.targetId;
        if (tid !== undefined) live.frameWait.delete(tid);
      }
      // The answer to a still (Page.captureScreenshot), and any answer that carries picture data
      // (`result.data`), whatever the client sent under its id: judged where its tab is now, not when
      // it was asked, since the tab may have moved in between. One the link may not show is an error.
      if (o !== undefined && o.method === undefined && Number.isSafeInteger(o.id)) {
        const k = stillKey(o.sessionId, o.id);
        const asked = live.stills.get(k);
        if (asked !== undefined) live.stills.delete(k);
        if (asked !== undefined || typeof o.result?.data === 'string') {
          const sid = typeof o.sessionId === 'string' ? o.sessionId : asked;
          if (sid === undefined || !liveShows(live, sid, true)) {
            return ws.send(JSON.stringify({ id: o.id, ...(typeof o.sessionId === 'string' ? { sessionId: o.sessionId } : {}),
              error: { code: -32000, message: 'the tab is on a page this live link does not show' } }));
          }
        }
      }
      // A drive link may step to a history entry it was shown: the answer that showed it is read here,
      // as the restricted filter's relay reads it (cdp-filter.cjs historyAnswer).
      if (live.link.m === 'drive' && o?.result?.entries !== undefined) filter.historyAnswer(m, live.st);
      // A discovery event updates what is known either way; the client sees it only if it asked.
      const drop = discoveryEvent(live, o) === false;
      const out = filter.event(m, live.sessions, live.st);
      return drop || out === null ? 1 : ws.send(out);
    },
    close: (code?: number, reason?: string) => ws.close(code, reason),
    getBufferedAmount: () => ws.getBufferedAmount(),
  };
}

/** The relay's own discovery is on (or failed, which closes the link): the held messages go. */
function discoveryAnswered(ws: Ws, live: LiveState, m: any) {
  clearTimeout(live.discoverTimer);
  if (m.error !== undefined) { closeWs(ws, 1011, 'live link: the browser refused target discovery'); return; }
  live.ready = true;
  for (const h of live.held.splice(0)) cdpMessage(ws, h);
}

/** One discovery event: the target's state is recorded (the filter judges sessions by it), and
 *  the event goes on (true) only to a client that asked for discovery itself. */
function discoveryEvent(live: LiveState, e: any): boolean | undefined {
  if (!DISCOVERY_EVENTS.has(e?.method)) return undefined;
  const t = e.params?.targetInfo as TargetInfo | undefined;
  if ((e.method === 'Target.targetCreated' || e.method === 'Target.targetInfoChanged') && t && typeof t.targetId === 'string') {
    live.infos.set(t.targetId, t);
    live.st.targets.set(t.targetId, { type: t.type, url: t.url });
    // Seen on a page this link does not show: its pictures are held until holdMs after the last sighting.
    const isWeb = POLICIES[live.link.m as LiveMode]?.webTarget ?? filter.webTarget;
    if (!isWeb({ type: t.type, url: t.url })) hide(live, t.targetId);
  } else if (e.method === 'Target.targetDestroyed' && typeof e.params?.targetId === 'string') {
    live.infos.delete(e.params.targetId);
    live.st.targets.delete(e.params.targetId);
  }
  return live.clientDiscovers;
}

/** A target was seen on a page the link does not show: its pictures are held for holdMs, and its
 *  stills until its first shown frame after that (at most FRAME_WAIT_MS more). */
function hide(live: LiveState, targetId: string) {
  const now = Date.now();
  live.heldUntil.set(targetId, now + holdMs);
  live.frameWait.set(targetId, now + holdMs + FRAME_WAIT_MS);
}

/** Whether a link may see a picture of a session's page now: its policy watches the page (as
 *  liveScope.ts sessionShows judges it), the tab was not on a hidden page within holdMs, and, for a
 *  still, a shown frame has come since it was (or FRAME_WAIT_MS passed). Best effort: it knows where
 *  a tab is from what Chromium reports. */
function liveShows(live: LiveState, sessionId: string, still = false): boolean {
  const policy = POLICIES[live.link.m as LiveMode];
  const tid = live.sessions.get(sessionId)?.targetId;
  if (!policy || !sessionShows(policy, live.sessions, live.st, sessionId)) {
    if (tid !== undefined) hide(live, tid);
    return false;
  }
  if (tid === undefined) return true;
  const now = Date.now();
  const until = live.heldUntil.get(tid);
  if (until !== undefined && now < until) return false;
  if (until !== undefined) live.heldUntil.delete(tid);
  if (still) {
    const wait = live.frameWait.get(tid);
    if (wait !== undefined && now < wait) return false;
    if (wait !== undefined) live.frameWait.delete(tid);
  }
  return true;
}

/** The client's own Target.setDiscoverTargets (browser level, parsed), answered here: the relay's
 *  discovery stays on whatever the client asks, and the method is in neither scope, so no
 *  spelling of it reaches Chromium. Turning it on reports every known target as Chromium would
 *  (Target.targetCreated, then the answer). One with a session, or no integer id, is the scope's
 *  to refuse. */
function clientDiscovery(ws: Ws, live: LiveState, m: any): boolean {
  if (m?.method !== 'Target.setDiscoverTargets' || m.sessionId !== undefined || !Number.isSafeInteger(m.id)) return false;
  const on = m.params?.discover === true;
  if (on && !live.clientDiscovers) for (const info of live.infos.values()) send(ws, { method: 'Target.targetCreated', params: { targetInfo: info } });
  live.clientDiscovers = on;
  send(ws, { id: m.id, result: {} });
  return true;
}

// ── messages ────────────────────────────────────────────────────────────────

const text = (m: string | Buffer | ArrayBuffer | Uint8Array) =>
  typeof m === 'string' ? m : Buffer.from(m instanceof ArrayBuffer ? new Uint8Array(m) : m).toString('utf8');

/**
 * One client message on a preview socket. True when this module handled it (forwarded what
 * its policy let through, or answered a refusal); false to let the gateway forward it as is.
 */
export function cdpMessage(ws: Ws, message: string | Buffer | ArrayBuffer | Uint8Array): boolean {
  const tag = (ws.data as { kind?: string }).kind === 'sandbox-proxy' ? tagOf(ws) : undefined;
  if (!tag) return false;
  if (tag.live) {
    const t = text(message);
    // Decided on the parsed message, never on its text (parseMessage).
    const m = parseMessage(t);
    // The page's own calls never reach Chromium: they need no discovery first.
    if (platinumMethod(ws, tag.live, m)) return true;
    if (!tag.live.ready) { tag.live.held.push(t); return true; }
    if (clientDiscovery(ws, tag.live, m)) return true;
    // A mode this process has no policy for takes nothing (never the restricted filter's own default).
    const policy = POLICIES[tag.live.link.m as LiveMode];
    if (!policy) {
      const m0 = parseMessage(t);
      send(ws, { id: Number.isSafeInteger(m0?.id) ? m0.id : 0, error: { code: -32601, message: `this live link's mode (${String(tag.live.link.m)}) takes no command here` } });
      return true;
    }
    // No id reused on a session while a still under it waits for its answer: the first answer with
    // that id would otherwise be taken for the still's (Chromium takes duplicate ids).
    if (m && Number.isSafeInteger(m.id) && tag.live.stills.has(stillKey(m.sessionId, m.id))) {
      send(ws, { id: m.id, ...(typeof m.sessionId === 'string' ? { sessionId: m.sessionId } : {}),
        error: { code: -32600, message: `id ${m.id} is still waiting for its answer on this session; use another` } });
      return true;
    }
    const v = filter.command(t, tag.live.sessions, tag.live.st, policy);
    if (v.forward !== undefined && IMAGE_METHODS.has(m?.method) && typeof m?.sessionId === 'string' && Number.isSafeInteger(m.id)) {
      if (tag.live.stills.size >= 4096) tag.live.stills.delete(tag.live.stills.keys().next().value!);
      tag.live.stills.set(stillKey(m.sessionId, m.id), m.sessionId);
    }
    if (v.forward !== undefined) forwardSandboxProxyMessage(ws, v.forward);
    else try { ws.send(v.reply!); } catch { /* closed */ }
    return true;
  }
  const gate = activeGate(ws.data.sbxId);
  if (!gate) return false;
  const v = gateCommand(text(message), { id: gate.id, block: gate.block });
  if ('reply' in v) { try { ws.send(v.reply); } catch { /* closed */ } }
  else forwardSandboxProxyMessage(ws, gate.block === 'all' ? remapped(tag.own, v.forward) : v.forward);
  return true;
}

/**
 * The live page's own calls, answered here and never sent to Chromium:
 *   Platinum.getLiveInfo      the link's mode and expiry, and the handoff, if any
 *   Platinum.completeHandoff  {result: "done"|"failed", note?}, on a handoff's link only
 */
function platinumMethod(ws: Ws, live: LiveState, m: any): boolean {
  if (typeof m?.method !== 'string' || !m.method.startsWith('Platinum.')) return false;
  const id = Number.isSafeInteger(m.id) ? m.id : 0;
  const reply = (body: object) => send(ws, { id, ...body });
  const { link } = live;
  if (m.method === 'Platinum.getLiveInfo') {
    const gate = gates.get(link.s);
    reply({
      result: {
        mode: link.m, link_id: link.k, browser_id: link.b, expires_at: new Date(link.x * 1000).toISOString(),
        handoff: handoffInfo(gate), own_handoff: !!link.h && gate?.id === link.h,
      },
    });
    return true;
  }
  if (m.method === 'Platinum.completeHandoff') {
    const result: HandoffResult = m.params?.result === 'failed' ? 'failed' : 'done';
    const note = typeof m.params?.note === 'string' ? m.params.note : undefined;
    if (!link.h) { reply({ error: { code: -32601, message: 'Platinum.completeHandoff needs a handoff\'s live link' } }); return true; }
    void endHandoff(link.s, link.h, result, note, { via: 'live_link' }).then(
      (r) => reply(r ? { result: { id: r.id, status: r.status } } : { error: { code: -32000, message: 'this handoff has already ended' } }),
      (e) => reply({ error: { code: -32000, message: `the handoff could not be completed: ${(e as Error).message}` } }),
    );
    return true;
  }
  reply({ error: { code: -32601, message: `${m.method} is not a Platinum method` } });
  return true;
}

/** Tests: what this process knows, and a way to start clean. */
export const _test = {
  gates, sockets, pollOnce, started, ended, revoked,
  markFresh() { lastPoll = Date.now(); },
  setDiscoveryStartMs(ms: number) { discoveryStartMs = ms; },
  setHoldMs(ms: number) { holdMs = ms; },
  /** Off: nothing is read from the database (a test that sets the handoffs itself). */
  setPolling(on: boolean) { pollingOn = on; },
  reset() { gates.clear(); sockets.clear(); lastPoll = 0; pollingOn = true; discoveryStartMs = 10_000; holdMs = 300; if (timer) { clearInterval(timer); timer = null; } },
};
