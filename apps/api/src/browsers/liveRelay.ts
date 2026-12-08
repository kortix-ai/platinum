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
//                   active on its browser (with the connection's GateState; a refused
//                   Runtime.evaluate in a named context is followed by that context announced
//                   again). Everything else is untouched (returns false).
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
// A headful browser's display stream (SCREEN_PATH, rfbScope.ts) comes in the same way, with the
// same token and the same checks, and is relayed byte for byte through an RfbSession, both ways:
// the link's mode decides what input goes on (a view or control link's stream is pixels only; a
// control link's input goes over its CDP link). A text frame from the guest never reaches the
// viewer (noVNC reads binary only). A preview token is refused on that
// path (screenRefusal), so an agent holding the browser's CDP URL cannot drive the screen while a
// person holds a handoff. The stream is a person's view: like a CDP live link it is never gated by
// a handoff, and it closes on revoke, on its handoff's end, and through the same poll.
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
// every other one from a poll that runs every POLL_MS while this process holds a CDP connection
// (and at once when it starts). Until a process has read a handoff, an agent's connection there is
// not held by it. So the person's input waits until no process can be relaying an agent unheld.
// The relay has two database clients of its own, one connection each, outside the request pool:
// the poll's (its read and this process's ack writes, nothing else) and the other one (the ack
// check, and what a poll does after its ack: expiry, ends and revokes from other processes, the
// GC, each one statement, off the poll's path). A statement on either that has not settled
// watchdogMs after it was sent (a socket gone silent never answers) closes its client.
//
//   acks        each poll reads the active handoffs and, in the same statement, read_at: the start
//               of its transaction on the database's clock, which comes before the statement's
//               snapshot (an answer not strictly from the primary is refused). Once their rows are
//               in `gates`, it writes read_at to this process's ack row,
//               `browser.live.ack.<host>.<pid>.<boot>`, whose updated_at is when that write ran
//               (clock_timestamp). Only when that write commits does lastReadAt (this process's
//               clock, when the read was sent) move, and only for a read that began within
//               ACK_GAP_MS of the last ack write, on the database's clock (the read says so). A
//               failed ack write is a failed poll. A process that stops polling (no CDP connection
//               left) clears lastReadAt and writes `idle` to its row. One that shuts down (server.ts
//               gracefulShutdown, retireLiveRelay) is fenced for good, then writes `idle` (1 s at
//               most, never holding up the shutdown).
//   fenced      a process whose last landed read was sent FENCE_AFTER_MS (8 s) ago or more holds
//               every agent connection as under block "all" (events dropped, frames acked,
//               commands refused with why and when to retry), whatever handoff it knows of: that
//               one may have ended and another, stricter, started since. One with no read since it
//               started or went idle is fenced until a read lands. 8 s is an outage, not a hiccup.
//   holdInput   a control link's input sent before its handoff's input opens waits (and every
//               command after it, but the screencast's frame acks), and this process asks the
//               database every ACK_CHECK_MS while it does, reading the handoff's own row (its
//               written_at and input_at) and the other processes' acks. Input opens at the earliest
//               of
//                 (a) every other ack row lets it: read_at >= the handoff's written_at (live.ts
//                     openHandoffInput), or idle, or not written for STALE_ACK_MS;
//                 (b) the database's clock is past input_at: written_at + FENCE_AFTER_MS +
//                     HANDOFF_CLOCK_MARGIN_MS;
//                 (c) a last resort, for a database this process cannot ask: its own clock is
//                     localSlackMs (5 s) past input_at.
//               It then goes on in order, judged then; input held for a handoff that ended first is
//               refused. Until a command of the link's is held, nothing of it waits.
//
// The invariant: once a handoff's input is open, every process has it in `gates` or is fenced.
//   - read_at >= written_at: written_at is the start of a statement sent after the handoff's row
//     committed, and read_at is no later than the read's snapshot, so the read saw the row, and
//     the row was in that process's `gates` before its ack was written. A process keeps a handoff
//     it has read until it reads it ended.
//   - (b): a process that has not read the handoff sent every read that landed before written_at
//     (each read_at, no earlier than its send, is before it), and input_at is more than
//     FENCE_AFTER_MS after written_at, both on the database's clock: it is fenced. (c) holds as long
//     as this process's clock is less than localSlackMs + the margin off the database's.
//   - a stale row: the risk is a read sent before written_at whose ack commits after the check. A
//     read counts (moves lastReadAt) only if it began within ACK_GAP_MS of the last committed ack
//     write before it (its updated_at, the database's clock); when the poll's own clock says it
//     might not, it writes its ack row first. If that write is the one the check saw, more than
//     STALE_ACK_MS before the check, the read began (and was sent) more than FENCE_AFTER_MS before
//     the check, and the process is fenced whenever it lands. If the check did not see that write,
//     it committed after the check's snapshot, so the read was sent after the handoff committed
//     and saw it. An idle row is the same: written after lastReadAt was
//     cleared, and followed by an ack write before the next read. A retiring process (shutting
//     down) is fenced for good before it writes `idle`, and no read of its counts again.
//   - a process that dies without writing `idle` (SIGKILL, a crash, a database that did not take
//     the write within 1 s of SIGTERM) leaves its row as it was. That row holds a handoff's input
//     until it goes stale, STALE_ACK_MS (11.5 s) after its last write, and never past input_at:
//     for that long after such a death, a new handoff's input can wait up to 8.5 s.
//   - no row: a process that never polled is a stale one; the GC deletes rows not written for 10
//     minutes. Acks the check cannot read (a stall, a standby) hold the input until input_at.
// Input sent through a link whose process has not read the handoff yet is not the handoff's: a page
// sends the person's input once Platinum.getLiveInfo or Platinum.handoffStarted shows the handoff.
//
// A person's window (Platinum.fitWindow, flags.browser_fit_window, fitWindow.ts): the person in control
// sends the size of the area they see, and the browser's window is resized to it in the guest. Only the
// handoff's own link may, or a drive link that names the active handoff (drive links are minted only with
// the org's own credentials: the dashboard holds one); never a view link, whatever it sends. It waits for
// the handoff's input to open, as the person's input does, and is marked on the handoff's row before every
// fit (live.ts markHandoffFitted, which matches only an active handoff before its end: whichever process ends it puts the
// window back first, and a fit after the end, on any process, is refused). Fits run one at a time per
// handoff on this process, FIT_GAP_MS apart at least, and per link the latest replaces one still waiting.
// Revoked links are closed by the same poll on every process (at once on the one that revoked).

import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { and, eq, isNull, sql, type SQL } from 'drizzle-orm';
import * as dbClient from '../db/client';
import { db } from '../db/client';
import { LIVE_POLL_DB_MAX } from '../db/poolSize';
import { parseSandboxHost } from '../../../edge/src/sandboxHost';
import { createWsBudget, rateLimitedBudgetLog } from '../../../edge/src/wsBudget';
import { mintExposedPortUrl } from '../api/sandboxes';
import { isCurrent, restrictedRecord } from './restrictedGate';
import { browserDisplayStreamEnabled, browserFitWindowEnabled } from '../config';
import { forwardSandboxProxyMessage, signedPreviewGrant, type SandboxProxyWSData } from '../sandboxProxy';
import { startRevocationRead, type EarlyRevocation } from '../previewRevocation';
import { dropHeldBeat, heldActivity, sandboxesEndingOnIdle, touchHeld, writeHeldBeat } from '../compat/browsers/heldActivity';
import { captureMessage } from '../observability';
import { BROWSER_PORT, SCREEN_PATH, kindOfTemplate } from './image';
import { browsers } from './schema';
import { sandboxes, templates } from '../db/schema';
import { RfbSession, bytesOf, concatBytes } from './rfbScope';
import {
  asRecord, DB_TIME, endHandoff, expireHandoffs, HANDOFF_CLOCK_MARGIN_MS, HANDOFF_FENCE_AFTER_MS, HANDOFF_POLL_MS, handoffInputAt, handoffKey,
  isLiveToken, keysIn, markHandoffFitted, onHandoffChange, pollHandoffs, readLiveToken, revocationKey, rowsOf, screenFor,
  type HandoffRecord, type HandoffResult, type LiveClaims,
} from './live';
import {
  CONTROL_METHODS, evaluationAnswer, filter, gateCommand, judgeEvent, namedContext, newGateState, parseMessage, policyFor, POLICIES, screencastFrame, sessionShows,
  stripAnswer, thrownAnswer, VIEW_METHODS,
  type FilterState, type Gate, type GateState, type HandoffBlock, type LiveMode, type Policy, type RefusedContext,
} from './liveScope';
import { originGuard } from './liveOrigins';
import { fitWindow } from './fitWindow';

const POLL_MS = HANDOFF_POLL_MS;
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
/** A read older than this is not trusted for a new connection: it reads again first. */
const FRESH_MS = POLL_MS;
const CONNECT_READ_TIMEOUT_MS = 2000;
/** How long an agent's command waits for a read of the handoffs, when it meets this process fenced
 *  with no handoff known (agentWaits), before it is refused as fenced. One poll is three statements;
 *  a process's first one also opens its own database client, which can take longer than the connect's
 *  own 2 s wait (ensureFresh). With that wait, under FENCE_AFTER_MS: past it, an outage. */
const AGENT_WAIT_MS = 5000;
let agentWaitMs = AGENT_WAIT_MS;
/** Commands, or bytes of them, an agent may have waiting at once; past either, refused as fenced. */
const AGENT_WAIT_MAX = 256, AGENT_WAIT_BYTES = 1 << 20;
/** How long a display stream waits for the display's RFB greeting before it closes. */
let screenGreetingMs = 10_000;
/** From this long after the last landed read was sent, this process may be missing a handoff whose
 *  input is open: it holds every agent connection (fenced). */
const FENCE_AFTER_MS = HANDOFF_FENCE_AFTER_MS;
/** A read counts only if it began within this long of the last ack write, both on the database's
 *  clock (the invariant above). Polls are POLL_MS apart; this leaves room for a round trip of 2 s. */
const ACK_GAP_MS = 3000;
/** A poll writes its ack row before it reads when its own clock says the read might begin later
 *  than ACK_GAP_MS after the last ack write: this much early, for the way there. */
const MARK_EARLY_MS = 500;
/** An ack row not written for this long holds no handoff's input (the invariant above). */
const STALE_ACK_MS = FENCE_AFTER_MS + ACK_GAP_MS + HANDOFF_CLOCK_MARGIN_MS;
/** While a control link's input is held, how often its process reads the others' acks. */
const ACK_CHECK_MS = 150;
/** How often a poll deletes the ack rows of processes gone for good (not written for 10 minutes). */
const ACK_GC_MS = 60_000;
const ACK_PREFIX = 'browser.live.ack.';
/** This process's ack row: host, pid and a boot nonce, so a pid reused (a container's 1) is another row. */
const ackKey = `${ACK_PREFIX}${hostname()}.${process.pid}.${randomBytes(4).toString('hex')}`;
/** A statement of the relay's that has not answered by then is cancelled; the next one tries again. */
const POLL_DEADLINE_MS = 5000;
/** A statement of the relay's not settled by then (the deadline cancels a running statement; a
 *  socket gone silent never answers at all) drops its client: the connection is closed, the
 *  statement fails, and the next statement opens a new client. */
let watchdogMs = POLL_DEADLINE_MS + 1000;
/** The person's input opens on the database's say (opened); this process's own clock opens it only
 *  this long after input_at, for a database it cannot ask (the margin is for its clock). */
let localSlackMs = 5000;

type Ws = import('bun').ServerWebSocket<SandboxProxyWSData>;
type TargetInfo = { targetId: string; type?: string; url?: string; [k: string]: unknown };
type LiveState = {
  link: LiveClaims; sessions: Map<string, { targetId?: string; type?: string; url?: string }>; st: FilterState;
  /** The link's scope: its mode's, or, limited to origins, that with its rules on top (liveScope.ts policyFor). */
  policy?: Policy;
  /** A link limited to origins: its rules as the guest must name them first (limitUpstream), and whether it has. */
  guard?: { want: string; acked: boolean };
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
  /** The browser is headful: the same link opens its display stream (Platinum.getLiveInfo). */
  screen: boolean;
  /** The browser is headful (whether or not it streams its display): its window fills the display, and is never fitted. */
  headful: boolean;
  /** Platinum.fitWindow: one runs at a time, and the latest asked waits behind it (one it replaced is answered so). */
  fit?: { busy: boolean; next?: FitCall };
  /** Image commands sent on (Page.captureScreenshot and the like): stillKey(session, id) -> CDP session. */
  stills: Map<string, string>;
  /** Targets last seen on a page this link does not show, and until when their pictures are held. */
  heldUntil: Map<string, number>;
  /** Targets back from a hidden page whose stills wait for a first shown frame, until this deadline. */
  frameWait: Map<string, number>;
  /** A control link's input sent before the handoff's input_at, in order (holdInput), its bytes,
   *  the handoff it waits for, and the timer that sends it on. */
  input: string[];
  inputBytes: number;
  inputFor?: string;
  inputTimer?: ReturnType<typeof setTimeout>;
  /** How many of the held messages are mouse moves, and whether the last one is. */
  inputMoves: number;
  lastMove: boolean;
};
/** One Platinum.fitWindow: its id, the tab and the size, and the handoff it was asked under. */
type FitCall = { id: number; targetId: string; width: number; height: number; handoff: string };
/** A display stream's connection: its link and the session that filters it (rfbScope.ts). */
/** A display stream: its link, its RFB session, and the next turn of parsing the display's bytes, when
 *  one call left some (RfbOut.more). */
type ScreenState = { link: LiveClaims; rfb: RfbSession; greeted: boolean; timer?: ReturnType<typeof setTimeout>; later?: ReturnType<typeof setImmediate> };
/** Commands the relay sends on a connection itself (negative ids, whose answers it keeps), and,
 *  on an agent's, the commands it let through during a block "all" handoff, sent on under ids of
 *  the relay's own (negative, from the same counter) and mapped back to the agent's on answer. */
type Own = { next: number; pending: Set<number>; remap: Map<number, unknown> };
/** An agent's connection: the gate's state for it (liveScope.ts GateState); its execution
 *  contexts as Chromium announced them (trackContexts), by session ('' for the browser's own)
 *  and id, each with the bytes it holds of the context budget; the bytes it holds in all, and
 *  its sandbox, which they are charged to; its evaluations that named a context, by session and
 *  command id (noteInflight); and the contexts announced again after a withheld answer during
 *  the handoff `announcedIn`. */
type AgentState = {
  gate: GateState; sbx: string; org: string; heldBytes: number;
  contexts: Map<string, { sessionId: string; context: Context; bytes: number }>;
  inflight: Map<string, RefusedContext>;
  announced: Set<string>; announcedIn?: string;
  /** Its commands waiting for this process's next read of the handoffs (agentWaits), in order. */
  waiting?: { msgs: string[]; bytes: number };
};
type CdpTag = { live?: LiveState; screen?: ScreenState; agent?: AgentState; own: Own };
const tagOf = (ws: Ws) => (ws.data as SandboxProxyWSData & { cdp?: CdpTag }).cdp;
/** The live link a socket came in with: a CDP live link's, or a display stream's. */
const linkOf = (ws: Ws): LiveClaims | undefined => { const t = tagOf(ws); return t?.live?.link ?? t?.screen?.link; };

// ── what this process knows ─────────────────────────────────────────────────

/** Active handoffs by sandbox. */
const gates = new Map<string, HandoffRecord>();
/** Open CDP connections on this process: live links' and agents'. */
const sockets = new Set<Ws>();
/** When the last read of the active handoffs that landed (counted, its ack committed) was SENT
 *  (epoch ms): every handoff written before then is in `gates`. 0: none since start or idle. */
let lastReadAt = 0;
/** The database's time (microseconds) of the last ack write that committed; null: none since start or
 *  idle. A read counts only if it began within ACK_GAP_MS of it. */
let ackedAt: string | null = null;
/** When that write was sent (this process's clock), to tell when the next read might begin too late. */
let ackSentAt = -Infinity;
/** This process has sent an ack write: it may have a row (its key is this boot's). */
let wroteRow = false;
/** When a poll last deleted the ack rows of processes gone for good. */
let gcAt = 0;
let polling: Promise<void> | null = null;
let tidying: Promise<void> | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
/** The poll's database steps (a poll, the idle note) run one at a time, in order. */
let steps: Promise<unknown> = Promise.resolve();
function step<T>(f: () => Promise<T>): Promise<T> {
  const p = steps.then(f);
  steps = p.catch(() => {});
  return p;
}
/** Shutting down (retireLiveRelay): no more reads, fenced for good. */
let retired = false;
/** Each poll's number, and the last one that read each handoff active (by id): a check after a poll
 *  never ends a handoff a later poll read active. */
let pollSeq = 0;
const seenIn = new Map<string, number>();
/** The watchdog dropped the poll's connection: the next poll goes at once, not at the next tick. */
let redo = false;
/** Handoffs whose input opened on this process before input_at: every other process acked them. */
const opened = new Set<string>();
/** Handoffs whose acks this process is reading, while input waits for them. */
const watching = new Set<string>();

type Exec = { execute(q: SQL): Promise<unknown> };
type Raw = { db: Exec; end(): void };
/** A client of the relay's own: one connection outside the request pool (a request flood or a slow
 *  request cannot hold up the reads that keep the lock current), with a statement deadline. A
 *  test's partial stub of db/client (no makeClient) shares its db. */
function makeRaw(role: string): Raw {
  const make = (dbClient as { makeClient?: typeof dbClient.makeClient }).makeClient;
  if (typeof make !== 'function' || !dbClient.url) return { db, end: () => {} };
  const c = make(dbClient.url, LIVE_POLL_DB_MAX / 2, `platinum-cp-live-${role}-${process.pid}`, { statementDeadlineMs: POLL_DEADLINE_MS });
  return { db: c.db, end: () => { try { void (c.sql as any).end?.({ timeout: 0 })?.catch?.(() => {}); } catch { /* gone */ } } };
}
let rawFactory: (role: string) => Raw = makeRaw;
/** `raw` behind the watchdog: a statement not settled within watchdogMs closes the client, fails,
 *  and `drop` forgets the client, so the next statement opens a new one. */
function watched(raw: Raw, drop: () => void): Exec {
  return {
    execute(q: SQL) {
      let t: ReturnType<typeof setTimeout> | undefined;
      const dead = new Promise<never>((_, reject) => {
        t = setTimeout(() => {
          drop();
          raw.end();
          reject(new Error(`no answer in ${watchdogMs} ms: the connection is dropped`));
        }, watchdogMs);
        (t as { unref?: () => void }).unref?.();
      });
      return Promise.race([raw.db.execute(q), dead]).finally(() => clearTimeout(t));
    },
  };
}
// LIVE_POLL_DB_MAX (2): the poll's reads and this process's ack writes on one connection; the ack
// check and what a poll does after its ack on the other, so neither queues behind the other.
let pollClient: Exec | null = null;
let sideClient: Exec | null = null;
function pollDb(): Exec {
  if (!pollClient) { const c = watched(rawFactory('poll'), () => { if (pollClient === c) { pollClient = null; redo = true; } }); pollClient = c; }
  return pollClient;
}
function sideDb(): Exec {
  if (!sideClient) { const c = watched(rawFactory('side'), () => { if (sideClient === c) sideClient = null; }); sideClient = c; }
  return sideClient;
}

const send = (ws: Ws, m: object) => { try { ws.send(JSON.stringify(m)); } catch { /* closed */ } };
const closeWs = (ws: Ws, code: number, reason: string) => { sockets.delete(ws); try { ws.close(code, reason); } catch { /* closed */ } };
/** Handoff links whose own Platinum.completeHandoff is being answered. endHandoff tells this
 *  process the handoff ended (ended()) before it resolves; closing the link there would send the
 *  answer to a closed socket, so a viewer awaiting it would never get one. */
const answering = new WeakSet<Ws>();
const handoffInfo = (r: HandoffRecord | undefined) => r ? {
  id: r.id, block: r.block, instructions: r.instructions, started_at: r.started_at, expires_at: r.expires_at,
  input_at: new Date(handoffInputAt(r)).toISOString(),
} : null;

function started(r: HandoffRecord) {
  const prev = gates.get(r.sandbox_id);
  // Another took its place: this process missed its end (between two reads, or while it did not
  // read), so its pages are told now, its held input refused and its own link closed, with how it
  // ended as the new row keeps it (previous). Only when the row moved on twice since this process
  // read it is that not known: past its timeout it timed out, else it is reported done.
  if (prev && prev.id !== r.id) {
    const now = new Date().toISOString();
    const last = r.previous?.id === prev.id ? r.previous : undefined;
    ended(last
      ? { ...prev, status: last.status, note: last.note, ended_at: last.ended_at ?? now }
      : { ...prev, status: prev.expires_at < now ? 'timeout' : 'done', ended_at: now });
  }
  gates.set(r.sandbox_id, r);
  // A record read again unchanged; one whose input_at is now set (live.ts startHandoff) is told again.
  if (prev?.id === r.id && handoffInputAt(prev) === handoffInputAt(r)) return;
  for (const ws of sockets) {
    const live = tagOf(ws)?.live;
    if (ws.data.sbxId !== r.sandbox_id || !live) continue;
    send(ws, { method: 'Platinum.handoffStarted', params: handoffInfo(r) });
    // Held input waits for this handoff's input_at (and acks after its written_at), which just moved.
    if (live.inputTimer) { clearTimeout(live.inputTimer); live.inputTimer = undefined; armInput(ws, live); }
  }
}

function ended(r: HandoffRecord) {
  if (gates.get(r.sandbox_id)?.id === r.id) gates.delete(r.sandbox_id);
  opened.delete(r.id);
  seenIn.delete(r.id);
  for (const ws of [...sockets]) {
    const link = linkOf(ws);
    if (ws.data.sbxId !== r.sandbox_id || !link) continue;
    const live = tagOf(ws)?.live;
    if (live) {
      if (live.input.length && live.inputFor === r.id) refuseInput(ws, live, `the handoff it waited for (${r.id}) ended before it took control`);
      send(ws, { method: 'Platinum.handoffEnded', params: { id: r.id, status: r.status, note: r.note } });
    }
    // (A display stream carries RFB only: it hears of the end on its CDP link's page.)
    // The handoff's own link controlled the browser for the handoff only. One answering its own
    // Platinum.completeHandoff closes once that answer is sent (platinumMethod).
    if (link.h === r.id && !answering.has(ws)) closeWs(ws, 1000, `handoff ${r.status}`);
  }
  holds.delete(r.id);
  fitTurns.delete(r.id);
}

function revoked(sandboxId: string, linkId: string) {
  for (const ws of [...sockets]) {
    const link = linkOf(ws);
    if (link && ws.data.sbxId === sandboxId && link.k === linkId) closeWs(ws, 1008, 'live link revoked');
  }
}
onHandoffChange({ started, ended, revoked });

/** This process's ack row: what it has read (read_at, when given; a row written without one keeps
 *  the read it has), or that it went idle. Once the write commits: ackedAt (the database's time),
 *  ackSentAt, unless idle. */
async function writeAck(client: Exec, w: { readAt?: string; idle: boolean }): Promise<void> {
  const sent = Date.now();
  const patch = { ...(w.readAt ? { read_at: w.readAt } : {}), idle: w.idle, host: hostname(), pid: process.pid };
  wroteRow = true;
  // updated_at: when the write ran (clock_timestamp: after any wait for a lock or a retry). A read
  // is counted against it, and the check's staleness runs from it (the invariant above).
  const [r] = rowsOf(await client.execute(sql`/* live.ack */
    INSERT INTO region_state (key, value, updated_by, updated_at) VALUES (${ackKey}, ${JSON.stringify(patch)}::jsonb, 'browsers', clock_timestamp())
    ON CONFLICT (key) DO UPDATE SET value = region_state.value || EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = clock_timestamp()
    RETURNING ${DB_TIME('region_state.updated_at')} AS acked_at`));
  if (w.idle) { ackedAt = null; ackSentAt = -Infinity; return; }
  if (typeof r?.acked_at !== 'string') throw new Error('the ack write returned no time');
  ackedAt = r.acked_at;
  ackSentAt = sent;
}

/**
 * One poll, on its own client, one at a time: the read and its ack, nothing else. A read counts
 * (moves lastReadAt) if it began within ACK_GAP_MS of the last ack write, on the database's clock;
 * when this process's clock says it might not, the row is written first. What a poll does after
 * its ack (expiry, ends and revokes from other processes, the GC) runs on the other client, off
 * the poll's path (tidy): the next poll's read never waits for it.
 */
async function poll(): Promise<void> {
  const seq = ++pollSeq;
  const client = pollDb();
  if (!ackedAt || Date.now() - ackSentAt >= ACK_GAP_MS - MARK_EARLY_MS) await writeAck(client, { idle: false });
  const sentAt = Date.now();
  const { readAt, standby, counts, records } = await pollHandoffs(client, { after: ackedAt, gapMs: ACK_GAP_MS });
  // A standby's snapshot can be behind the primary's clock: its read proves nothing.
  if (standby) throw new Error('the database did not answer as the primary');
  const now = new Date().toISOString();
  const seen = new Set<string>();
  const expired: string[] = [];
  for (const r of records) {
    if (r.expires_at < now) { expired.push(r.sandbox_id); continue; }
    seen.add(r.sandbox_id);
    started(r);
    seenIn.set(r.id, seq);
  }
  // Every handoff written before readAt is in `gates` now: say so, and only then count the read.
  await writeAck(client, { readAt, idle: false });
  if (counts && !retired && sentAt > lastReadAt) lastReadAt = sentAt;
  // In `gates` but no longer active as read: ended on another process (or started after the read).
  tidy(seq, expired, [...gates].filter(([sid]) => !seen.has(sid)));
}

/** What a poll does after its ack, on the other client, one statement for each kind of thing,
 *  one round at a time: a round still running when the next poll lands leaves that poll's out
 *  (the poll after it covers the same ground). Fails alone: logged, the next round tries again. */
function tidy(seq: number, expired: string[], gone: [string, HandoffRecord][]) {
  if (tidying) return;
  tidying = (async () => {
    const client = sideDb();
    // Past their timeout: one update; the process that wins each records it (and tells its pages).
    if (expired.length) await expireHandoffs(expired, client);
    // Ended on another process: their rows read once, for the event the pages get, from the primary
    // only (a lagging answer could end a handoff a later poll read; otherwise the round is skipped).
    // One that reads active was started after the poll's read: it stays; so does one a later poll
    // read active.
    if (gone.length) {
      const [res] = rowsOf(await client.execute(sql`/* live.ended */
        SELECT pg_is_in_recovery() AS standby,
               COALESCE((SELECT jsonb_agg(jsonb_build_object('key', key, 'value', value)) FROM region_state
                          WHERE key IN ${keysIn(gone.map(([sid]) => handoffKey(sid)))}), '[]'::jsonb) AS rows`));
      if (res?.standby !== false) throw new Error('the ended check did not answer as the primary');
      const rows = (typeof res.rows === 'string' ? JSON.parse(res.rows) : res.rows) as { key: string; value: unknown }[];
      const cur = new Map(rows.map((x) => [x.key, asRecord(x.value)]));
      const now = new Date().toISOString();
      for (const [sid, r] of gone) {
        if (gates.get(sid)?.id !== r.id || (seenIn.get(r.id) ?? 0) > seq) continue;
        const c = cur.get(handoffKey(sid));
        if (c?.id === r.id && c.status === 'active' && c.expires_at >= now) continue;
        ended(c?.id === r.id && c.status !== 'active' ? c : { ...r, status: 'timeout', ended_at: now });
      }
    }
    // Revoked on another process.
    const keys = new Map<string, Ws[]>();
    for (const ws of sockets) {
      // A display stream's link too: it closes with its link (linkOf).
      const link = linkOf(ws);
      if (!link) continue;
      const k = revocationKey(link.b, link.k);
      keys.set(k, [...(keys.get(k) ?? []), ws]);
    }
    if (keys.size) {
      const rows = rowsOf(await client.execute(sql`/* live.revoked */ SELECT token FROM token_revocations WHERE token IN ${keysIn([...keys.keys()])}`));
      for (const { token } of rows) for (const ws of keys.get(token) ?? []) closeWs(ws, 1008, 'live link revoked');
    }
    // The ack rows of processes gone for good, at most once a minute.
    if (Date.now() - gcAt >= ACK_GC_MS) {
      gcAt = Date.now();
      await client.execute(sql`/* live.ack-gc */
        DELETE FROM region_state WHERE key LIKE ${`${ACK_PREFIX}%`} AND updated_at < now() - interval '10 minutes'`);
    }
  })().catch((e) => { console.warn('[browsers] live: after the poll:', (e as Error).message); }).finally(() => { tidying = null; });
}

/** No CDP connection left: this process stops reading, so it forgets it has read (fenced until a
 *  read lands again, which an ack write precedes) and says so in its row, which then holds no
 *  handoff's input. A connection that came back meanwhile keeps it polling. */
async function goIdle(): Promise<void> {
  if (sockets.size || timer || !pollingOn || retired) return;
  lastReadAt = 0;
  ackedAt = null;
  ackSentAt = -Infinity;
  await writeAck(pollDb(), { idle: true });
}

/**
 * Shutdown (server.ts gracefulShutdown, before it closes the live WebSockets): this process stops
 * reading the handoffs for good. From now on it holds every agent connection it still has (fenced,
 * and no read lifts it), then its ack row says idle, so a handoff started while it goes down does
 * not wait for the row to go stale. Bounded by `ms`: a database that does not take the write by
 * then leaves the row as it was (STALE_ACK_MS, as after a crash). Never throws. True when the row
 * says idle, or there is none.
 */
export function retireLiveRelay(ms = 1000): Promise<boolean> {
  retired = true;
  if (timer) { clearInterval(timer); timer = null; }
  lastReadAt = 0;
  ackedAt = null;
  ackSentAt = -Infinity;
  if (!pollingOn) return Promise.resolve(false);
  // Never wrote: it has no row (its key is this boot's), so nothing waits for it.
  if (!wroteRow) return Promise.resolve(true);
  // After a poll in flight, whose ack must not land after this one.
  const wrote = step(() => writeAck(pollDb(), { idle: true })).then(() => true, (e) => {
    console.warn('[browsers] live: idle note at shutdown failed:', (e as Error).message);
    return false;
  });
  return Promise.race([wrote, new Promise<boolean>((r) => { const t = setTimeout(() => r(false), ms); t.unref?.(); })]);
}

/**
 * Whether a handoff's control links take input now, on the database's say, read on the primary
 * from the handoff's own row (its written_at and input_at, whatever this process holds of it) and
 * the other processes' acks (the invariant above): every one allows it, or the database's clock is
 * past input_at. The row's times come back too.
 */
async function acksAllow(sbx: string, id: string): Promise<{ allow: boolean; gone?: true; writtenAt?: string; inputAt?: string; due?: boolean; waitingOn?: string[] }> {
  // `waiting_on` names the rows `waiting` counts (the same predicate), for the hold's log line (noteHeld).
  const [r] = rowsOf(await sideDb().execute(sql`/* live.acks */
    SELECT pg_is_in_recovery() AS standby,
           COALESCE(h.value->>'id' = ${id} AND h.value->>'status' = 'active', false) AS mine,
           h.value->>'written_at' AS written_at, h.value->>'input_at' AS input_at,
           COALESCE(now() >= (h.value->>'input_at')::timestamptz, false) AS due,
           w.n AS waiting, w.keys AS waiting_on
      FROM (SELECT 1) AS one LEFT JOIN region_state h ON h.key = ${handoffKey(sbx)},
      LATERAL (SELECT count(*)::int AS n,
                      COALESCE(array_agg(substr(a.key, ${ACK_PREFIX.length + 1}::int) || ' read ' || COALESCE(a.value->>'read_at', 'never')
                                         || ', written ' || floor(extract(epoch FROM now() - a.updated_at) * 1000)::bigint::text || ' ms ago'
                                         ORDER BY a.key), '{}') AS keys
                 FROM region_state a
                WHERE a.key LIKE ${`${ACK_PREFIX}%`} AND a.key <> ${ackKey}
                  AND NOT (COALESCE((a.value->>'read_at')::timestamptz >= (h.value->>'written_at')::timestamptz, false)
                           OR a.value->>'idle' = 'true'
                           OR a.updated_at <= now() - ${sql.raw(`interval '${STALE_ACK_MS} milliseconds'`)})) AS w`));
  const allow = r?.standby === false && r.mine === true && (r.due === true || Number(r.waiting) === 0);
  const waitingOn = Array.isArray(r?.waiting_on) ? r.waiting_on.map(String) : typeof r?.waiting_on === 'string' ? pgTextArray(r.waiting_on) : undefined;
  return {
    allow, ...(r?.standby === false && r.mine !== true ? { gone: true as const } : {}), ...(r?.mine === true && typeof r.written_at === 'string' ? { writtenAt: r.written_at } : {}),
    ...(r?.mine === true && typeof r.input_at === 'string' ? { inputAt: r.input_at } : {}),
    ...(r?.mine === true ? { due: r.due === true, ...(waitingOn ? { waitingOn } : {}) } : {}),
  };
}

/** A Postgres text[] in its text form ({a,"b c"}), for a driver that hands arrays back as text. */
function pgTextArray(t: string): string[] {
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|([^,{}]+)/g;
  for (let m; (m = re.exec(t));) out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : m[2]!);
  return out;
}

/**
 * Why a handoff's input waited, for one log line once it goes on or is refused (noteHeld): since when
 * this process held it, how its ack checks went (how many failed), and the other processes' rows the
 * last check that waited on any named. A person's input waits about a second when every process acks; a longer wait names
 * the process that held it.
 */
const holds = new Map<string, { since: number; checks: number; failed: number; due: boolean; waitingOn: string[] }>();
function noteHeld(id: string, outcome: string) {
  const h = holds.get(id);
  if (!h) return;
  holds.delete(id);
  const how = outcome !== 'sent' ? outcome : !opened.has(id) ? 'opened on this process\'s clock (input_at + slack: no ack check answered)'
    : h.due ? 'opened at input_at, on the database\'s clock' : 'opened on every other process\'s ack';
  console.log(`[browsers] live: handoff ${id}: the person's input waited ${Date.now() - h.since} ms, ${how}; `
    + `${h.checks} ack check(s), ${h.failed} failed; it waited on ${h.waitingOn.length ? h.waitingOn.join('; ') : 'no other process'}`);
}

let pollingOn = true;
/** One poll at a time; a failed one leaves what was known (and is logged), and lastReadAt where it
 *  was, so the fence comes down on time. */
function pollOnce(): Promise<void> {
  if (!pollingOn || retired) return Promise.resolve();
  polling ??= step(poll).catch((e) => { console.warn('[browsers] live: handoff poll failed:', (e as Error).message); })
    .finally(() => {
      polling = null;
      if (redo) { redo = false; void pollOnce(); }
    });
  return polling;
}

/** A CDP or live-view socket held open keeps a browser that ends on idle (a compat Kernel or Anchor
 *  session) in use, as those vendors count an open connection: this process's beat lists it, and the
 *  idle sweep never ends a session a live process holds (compat/browsers/heldActivity.ts). server.ts
 *  starts the beat at boot. */
export const idleEndHold = heldActivity({
  endsOnIdle: sandboxesEndingOnIdle, touch: touchHeld, heartbeat: writeHeldBeat, dropBeat: dropHeldBeat,
  onFence: (closed, sinceMs) => {
    console.warn(`[browsers] held-socket beat has not landed for ${Math.round(sinceMs / 1000)} s: closed ${closed} compat CDP/live socket(s) so their clients reconnect to a control plane that can register them`);
    captureMessage('compat held-socket beat not landing: sockets fenced', 'warning', { alertKey: 'compat_held_fence', closed, since_s: Math.round(sinceMs / 1000) });
  },
});

/** A process that cannot list a new connection in the held-socket registry (fenced: its beat has
 *  not landed for HELD_FENCE_MS; or its first beat has not landed yet) refuses one to a browser
 *  known to end on idle (a Kernel or Anchor session): 503, so the client's retry lands on a
 *  process that can. Any other sandbox's socket (a plain sandbox's port 3000 too), one no lookup
 *  answered for, and a plumbing socket, are never refused. */
export async function fencedRefusal(data: SandboxProxyWSData, hold: Pick<typeof idleEndHold, 'refuses'> = idleEndHold): Promise<Response | null> {
  if (data.plumbing || !(await hold.refuses(data.sbxId))) return null;
  return new Response(JSON.stringify({
    error: 'control_plane_fenced',
    message: 'This control plane cannot register the connection right now. Retry: it lands on one that can.',
  }), { status: 503, headers: { 'content-type': 'application/json', 'retry-after': '1' } });
}

/** Closed connections leave: what an agent's held of the context budget goes back. */
function sweep() {
  for (const s of sockets) if (s.readyState >= 2) { releaseContexts(tagOf(s)?.agent); sockets.delete(s); }
}

function track(ws: Ws) {
  void idleEndHold.hold(ws).catch(() => {});
  sockets.add(ws);
  if (timer || retired) return;
  // The next poll is POLL_MS away: one now, unless the last read is younger than a poll.
  if (Date.now() - lastReadAt >= POLL_MS) void pollOnce();
  timer = setInterval(() => {
    sweep();
    if (!sockets.size) {
      clearInterval(timer!); timer = null;
      void step(goIdle).catch((e) => { console.warn('[browsers] live: idle note failed:', (e as Error).message); });
      return;
    }
    closeStreamsOff();
    void pollOnce();
  }, POLL_MS);
  timer.unref?.();
}

/** Every poll: a display stream of an org whose display streaming is off now (flags.browser_display_stream,
 *  per org browserDisplayStream) closes, as a revoked link's does. Read from the config, no database. */
function closeStreamsOff() {
  for (const ws of [...sockets]) {
    const screen = tagOf(ws)?.screen;
    if (screen && ws.readyState < 2 && !browserDisplayStreamEnabled(screen.link.o)) closeWs(ws, 1008, 'display stream: display streaming is off');
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * flags.browser_fast_cdp_connect (server.ts, before the upgrade's route is read): an upgrade toward a
 * browser's CDP port carrying a preview token this control plane signed for the Host's sandbox
 * (sandboxProxy.ts signedPreviewGrant) starts its token's revocation read now (previewRevocation.ts
 * startRevocationRead, judged where it always is, after the route), and the read of the handoffs its
 * connection waits for when none younger than FRESH_MS has landed: tagCdpSocket's ensureFresh then finds
 * it landed, or joins it (one poll at a time). Undefined for any other request, which starts nothing.
 */
export async function earlyCdpReads(req: Request): Promise<EarlyRevocation | undefined> {
  const grant = await signedPreviewGrant(req);
  if (!grant || grant.port !== BROWSER_PORT) return undefined;
  if (Date.now() - lastReadAt >= FRESH_MS) {
    void pollOnce();
    idleUnlessTracked();
  }
  return startRevocationRead(grant.token, grant.sbxId);
}

/**
 * An early poll (earlyCdpReads) wrote this process's ack row active, as any poll does. An upgrade that then
 * opens a socket is tracked (track: the poll timer runs, and the row is kept up and marked idle when the last
 * socket closes). One refused after the poll (revoked, no route, not placed, a private port's token, fenced,
 * the edge) is never tracked: without this, the row stayed active until it went stale, and every handoff
 * started meanwhile waited on it. So one poll after the early poll, the row is marked idle, as when the last
 * socket closes (goIdle: nothing while a socket is held or the timer runs). In line behind the poll (step).
 * A later early poll moves the check one poll on.
 */
let idleCheck: ReturnType<typeof setTimeout> | null = null;
function idleUnlessTracked(): void {
  if (idleCheck) clearTimeout(idleCheck);
  idleCheck = setTimeout(() => {
    idleCheck = null;
    void step(goIdle).catch((e) => { console.warn('[browsers] live: idle note failed:', (e as Error).message); });
  }, POLL_MS);
  (idleCheck as { unref?: () => void }).unref?.();
}

/** Before a CDP connection opens: a read of the handoffs younger than FRESH_MS, waited for up to
 *  CONNECT_READ_TIMEOUT_MS. A database that does not answer lets the connection open, and fenced
 *  holds it as under block "all" until a read lands: refusing every CDP connection on a database
 *  blip would be an outage, and letting one through unheld would skip a handoff it cannot see. */
async function ensureFresh(): Promise<void> {
  if (Date.now() - lastReadAt < FRESH_MS) return;
  await Promise.race([pollOnce(), sleep(CONNECT_READ_TIMEOUT_MS)]);
}

/** A read sent after `t` (a later millisecond) has landed: waited for up to CONNECT_READ_TIMEOUT_MS. */
async function readSince(t: number): Promise<boolean> {
  const end = Date.now() + CONNECT_READ_TIMEOUT_MS;
  while (pollingOn && lastReadAt <= t) {
    const left = end - Date.now();
    if (left <= 0) return false;
    // A poll sent in t's own millisecond does not count: wait out the millisecond first.
    if (Date.now() <= t) { await sleep(1); continue; }
    const before = lastReadAt;
    await Promise.race([pollOnce(), sleep(left)]);
    if (lastReadAt === before && lastReadAt <= t) await sleep(Math.min(100, Math.max(0, end - Date.now())));
  }
  return true;
}

/** This process may be missing a handoff whose input is open: its last read that landed was sent
 *  FENCE_AFTER_MS ago or more (or it never read). Never while the poll is off (a test that sets
 *  the handoffs itself). */
function fenced(now = Date.now()): boolean {
  return pollingOn && (retired || now - lastReadAt >= FENCE_AFTER_MS);
}

// ── the upgrade ─────────────────────────────────────────────────────────────

const refused = (reason: string, status = 404) => new Response('Live link refused', {
  status, headers: { 'x-pt-edge-verdict': `live-${reason}`, 'cache-control': 'no-store' },
});

/** A path the guest could take for its display stream. The guest takes SCREEN_PATH exactly as it
 *  receives it (guest/screen.cjs); this judges loosely (any `.pt` segment, any case, decoded), so
 *  no spelling an edge or a proxy might normalize on the way reaches the screen unchecked. */
export function screenPathLike(pathname: string): boolean {
  let p = pathname;
  for (let i = 0; i < 3; i++) { try { const d = decodeURIComponent(p); if (d === p) break; p = d; } catch { break; } }
  return /(^|[/\\])\.pt([/\\?#;]|$)/i.test(p);
}

/** An upgrade toward a browser's display stream that carries no live link (a preview token in the
 *  query or a header): refused, before any edge leg. Null for anything else. */
export function screenRefusal(req: Request): Response | null {
  const host = parseSandboxHost(req.headers.get('host') ?? '');
  if (!host || host.port !== BROWSER_PORT) return null;
  const url = new URL(req.url);
  if (!screenPathLike(url.pathname) || isLiveToken(url.searchParams.get('t'))) return null;
  return refused('screen-needs-live-link');
}

/**
 * A preview upgrade carrying a live token: the request to send on instead (same host and path,
 * this process's preview token in `?t=`), with the link, and whether it is the display stream; or
 * the refusal. Null for any other request, except one toward the display stream without a live
 * link, which is refused (screenRefusal). Every refusal is a 404 that names its reason only in
 * x-pt-edge-verdict.
 */
export async function liveUpgrade(req: Request): Promise<{ req: Request; link: LiveClaims; screen: boolean; display: boolean; headful: boolean } | Response | null> {
  const url = new URL(req.url);
  const token = url.searchParams.get('t');
  if (!isLiveToken(token)) return screenRefusal(req);
  const host = parseSandboxHost(req.headers.get('host') ?? '');
  const link = readLiveToken(token);
  if (!link || !host) return refused('bad-token');
  if (host.port !== BROWSER_PORT || host.shortId !== link.s.replace(/^sbx_/, '').toLowerCase()) return refused('wrong-host');
  // The display stream is SCREEN_PATH exactly, as the guest matches it; any other spelling of it
  // would reach the guest as a CDP path, so it is refused rather than sent on.
  const screen = url.pathname === SCREEN_PATH;
  if (!screen && screenPathLike(url.pathname)) return refused('bad-screen-path');
  try {
    const [row] = await db.select({ id: browsers.id, template: templates.name, sealedAt: browsers.sealedAt, cdpAccess: browsers.cdpAccess }).from(browsers)
      .leftJoin(sandboxes, eq(sandboxes.id, browsers.sandboxId)).leftJoin(templates, eq(templates.id, sandboxes.templateId))
      .where(and(eq(browsers.id, link.b), eq(browsers.orgId, link.o), eq(browsers.sandboxId, link.s), isNull(browsers.deletedAt))).limit(1);
    if (!row) return refused('no-browser');
    // A full-CDP browser that holds a sealed profile's state gets no live connection: it would hand the
    // viewer's client every cookie of the profile (service.ts refuseSealedFullCdp refuses new links).
    if (row.sealedAt && row.cdpAccess !== 'restricted') return refused('sealed-full-cdp');
    // A headless browser has no display to stream: its view is the CDP screencast. A headful one
    // streams it behind flags.browser_display_stream (per org: browserDisplayStream).
    // A drive link or a link limited to origins has none either (live.ts screenFor).
    const headful = kindOfTemplate(row.template) === 'headful';
    const limited = !!link.a?.length;
    const display = headful && browserDisplayStreamEnabled(link.o) && screenFor(link.m, limited);
    if (screen && !display) {
      return refused(!headful ? 'no-display' : link.m === 'drive' ? 'screen-drive' : limited ? 'screen-limited' : 'screen-off');
    }
    const rev = await db.execute(sql`SELECT 1 FROM token_revocations WHERE token = ${revocationKey(link.b, link.k)} LIMIT 1`) as any[];
    if (rev.length) return refused('revoked');
    if (link.h) {
      await ensureFresh();
      if (gates.get(link.s)?.id !== link.h) {
        // Started on another process after this one's last read: one more read before refusing.
        if (!(await readSince(Date.now()))) return refused('unavailable', 503);
        if (gates.get(link.s)?.id !== link.h) return refused('handoff-ended');
      }
    }
    // A restricted browser not recorded current gets no live connection: its link predates an
    // upgrade its guest still needs, which a CDP URL, a live link or a resume made now brings first.
    const rec = await restrictedRecord(link.s);
    if (rec.restricted && !isCurrent(rec.version)) return refused('restricted-stale');
    // Rotate moves the port's generation: every link minted before it is gone with it.
    const minted = await mintExposedPortUrl(link.s, BROWSER_PORT, 60);
    if (!minted) return refused('port-not-exposed');
    const inner = new URL(minted.url).searchParams.get('t')!;
    const g = JSON.parse(Buffer.from(inner.split('.')[0]!, 'base64url').toString('utf8')).g ?? 0;
    if (g !== link.g) return refused('rotated');
    url.searchParams.set('t', inner);
    limitUpstream(url, link);
    const headers = new Headers(req.headers);
    for (const h of ['x-pt-token', 'x-pt-preview-token', 'x-daytona-preview-token']) headers.delete(h);
    return { req: new Request(url.toString(), { method: req.method, headers }), link, screen, display, headful };
  } catch (e) {
    console.warn('[browsers] live: link check failed:', (e as Error).message);
    return refused('unavailable', 503);
  }
}

/** Marks an upgraded socket's data before its edge leg is prepared. Async: an agent's waits for
 *  a fresh read of the handoffs (ensureFresh), and opens fenced if none lands. A socket this process
 *  cannot list in the held-socket registry is refused instead (fencedRefusal): the Response to answer.
 *  `opts` is liveUpgrade's: whether the link opened the display stream, and whether the browser has one. */
export async function tagCdpSocket(data: SandboxProxyWSData, link?: LiveClaims, opts: { screen?: boolean; display?: boolean; headful?: boolean } = {}): Promise<Response | undefined> {
  const d = data as SandboxProxyWSData & { cdp?: CdpTag; wrapClient?: (ws: Ws) => unknown };
  if (link || data.previewPort === BROWSER_PORT) {
    const refused = await fencedRefusal(data);
    if (refused) return refused;
  }
  if (link && opts.screen) {
    // Pixels only, whatever the link (rfbScope.ts): a drive link never gets here (liveUpgrade), and if one
    // did, its stream would still send no key or pointer event.
    const screen: ScreenState = { link, rfb: new RfbSession(link.m === 'view' ? 'view' : 'control'), greeted: false };
    d.cdp = { screen, own: { next: -1, pending: new Set(), remap: new Map() } };
    d.wrapClient = (ws) => {
      track(ws);
      screen.timer = setTimeout(() => {
        if (!screen.greeted) closeWs(ws, 1011, 'display stream: the browser\'s display did not answer (a browser started before display streaming has none)');
      }, screenGreetingMs);
      screen.timer.unref?.();
      return screenClient(ws, screen);
    };
    return;
  }
  if (link) {
    const sessions = new Map();
    const live: LiveState = {
      link, sessions, st: filter.newState(sessions), ready: false, held: [], infos: new Map(), clientDiscovers: false,
      policy: policyFor(link.m, link.a), ...(link.a ? { guard: { want: link.a.join(','), acked: false } } : {}),
      stills: new Map(), heldUntil: new Map(), frameWait: new Map(), input: [], inputBytes: 0, inputMoves: 0, lastMove: false,
      screen: !!opts.display, headful: !!opts.headful,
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
  const agent: AgentState = { gate: newGateState(), sbx: data.sbxId, org: data.orgId ?? '', heldBytes: 0, contexts: new Map(), inflight: new Map(), announced: new Set() };
  d.cdp = { agent, own };
  d.wrapClient = (ws) => { track(ws); return agentClient(ws, own, agent); };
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
 *  the agent's client can retry on, so nothing waits for it forever. An evaluation's is withheld
 *  as its script throwing that error (liveScope.ts thrownAnswer: Playwright would read a CDP error
 *  there as a navigation). */
const withheld = (m: any, hold: Hold) => {
  const message = `the answer is withheld: ${hold.who}; retry ${hold.again}`;
  return evaluationAnswer(m) ? thrownAnswer(m.id, m.sessionId, message) : JSON.stringify({
    id: m.id, error: { code: -32000, message }, ...(typeof m.sessionId === 'string' ? { sessionId: m.sessionId } : {}),
  });
};

// ── an agent's execution contexts ───────────────────────────────────────────

/** Chromium writes an event with its method first: the context events are read from text that
 *  starts so, and no other message of the agent's is parsed for this. */
const CONTEXT_EVENT = '{"method":"Runtime.executionContext';
const DETACHED_EVENT = '{"method":"Target.detachedFromTarget"';
/** What the relay keeps of an agent's contexts, whatever the page or the agent names them: an
 *  event larger than CONTEXT_EVENT_MAX is not kept (Chromium's own are a few hundred bytes, and
 *  the worlds Playwright and Puppeteer make have names under 64 characters; an isolated world's
 *  name is the agent's to choose, up to the message cap); a connection keeps at most CONTEXTS_MAX,
 *  the oldest going first; and every kept context is charged to its sandbox and to this process
 *  (contextBudget) and to its org (orgContextBudget), so neither many sessions nor many
 *  connections nor many sandboxes can grow it past CONTEXT_BYTES_PER_SANDBOX,
 *  CONTEXT_BYTES_PER_ORG and CONTEXT_BYTES. A context the budget refuses is not kept (it is
 *  not announced again: its client may keep a refused set-up until the page navigates). */
export const CONTEXT_EVENT_MAX = 1024;
export const CONTEXTS_MAX = 256;
export const CONTEXT_BYTES_PER_SANDBOX = 1024 * 1024;
export const CONTEXT_BYTES_PER_ORG = 8 * 1024 * 1024;
export const CONTEXT_BYTES = 64 * 1024 * 1024;
const contextBudget = createWsBudget({ maxBytes: CONTEXT_BYTES, maxPerSandboxBytes: CONTEXT_BYTES_PER_SANDBOX },
  rateLimitedBudgetLog((line) => console.warn(line), 10_000, Date.now, '[browsers] live contexts, per sandbox:'));
/** The same bytes by org: one org fills at most an eighth of the process's, so the others keep
 *  theirs. Refusals are logged, at most one line in 10 s each. */
const orgContextBudget = createWsBudget({ maxBytes: CONTEXT_BYTES, maxPerSandboxBytes: CONTEXT_BYTES_PER_ORG },
  rateLimitedBudgetLog((line) => console.warn(line), 10_000, Date.now, '[browsers] live contexts, per org:'));
/** A kept context's charge: the event's text, and the entry around it. */
const CONTEXT_ENTRY_BYTES = 128;
/** Evaluations naming a context kept per connection, the latest first to stay. */
const INFLIGHT_MAX = 256;

/** An execution context as an announcement needs it: Chromium's description, its fields only. */
type Context = { id: number; origin?: string; name?: string; uniqueId?: string; auxData?: { frameId?: string; isDefault?: boolean; type?: string } };
function slim(c: any): Context {
  const a = c.auxData && typeof c.auxData === 'object' ? c.auxData : undefined;
  const str = (k: string, o: any) => (typeof o[k] === 'string' ? { [k]: o[k] as string } : {});
  return {
    id: c.id, ...str('origin', c), ...str('name', c), ...str('uniqueId', c),
    ...(a ? { auxData: { ...str('frameId', a), ...(typeof a.isDefault === 'boolean' ? { isDefault: a.isDefault } : {}), ...str('type', a) } } : {}),
  };
}
const contextKey = (sessionId: string, id: number) => `${sessionId}\n${id}`;
function forget(agent: AgentState, k: string) {
  const v = agent.contexts.get(k);
  if (!v) return;
  agent.contexts.delete(k);
  agent.heldBytes -= v.bytes;
  contextBudget.give(agent.sbx, v.bytes);
  orgContextBudget.give(agent.org, v.bytes);
}
function dropSession(agent: AgentState, sessionId: string) {
  for (const [k, v] of agent.contexts) if (v.sessionId === sessionId) forget(agent, k);
}
/** A connection gone: what it held of the context budget goes back. */
function releaseContexts(agent: AgentState | undefined) {
  if (!agent) return;
  for (const k of [...agent.contexts.keys()]) forget(agent, k);
  agent.inflight.clear();
}

/** One Chromium message to an agent: its execution contexts as announced (created, destroyed,
 *  cleared, and a session's when it detaches), with or without a handoff, so a context a handoff
 *  refuses a Runtime.evaluate in, even one made before it, can be announced again. */
function trackContexts(agent: AgentState, text: string) {
  if (!text.startsWith(CONTEXT_EVENT) && !text.startsWith(DETACHED_EVENT)) return;
  const created = text.startsWith('{"method":"Runtime.executionContextCreated"');
  if (created && text.length > CONTEXT_EVENT_MAX) return;
  const m = parseMessage(text);
  if (!m) return;
  const sid = typeof m.sessionId === 'string' ? m.sessionId : '';
  if (m.method === 'Runtime.executionContextCreated') {
    const c = m.params?.context;
    if (!c || typeof c !== 'object' || !Number.isSafeInteger(c.id)) return;
    const k = contextKey(sid, c.id);
    forget(agent, k);
    if (agent.contexts.size >= CONTEXTS_MAX) forget(agent, agent.contexts.keys().next().value!);
    const bytes = text.length + CONTEXT_ENTRY_BYTES;
    if (!orgContextBudget.take(agent.org, bytes)) return;
    if (!contextBudget.take(agent.sbx, bytes)) { orgContextBudget.give(agent.org, bytes); return; }
    agent.contexts.set(k, { sessionId: sid, context: slim(c), bytes });
    agent.heldBytes += bytes;
  } else if (m.method === 'Runtime.executionContextDestroyed') {
    if (Number.isSafeInteger(m.params?.executionContextId)) forget(agent, contextKey(sid, m.params.executionContextId));
  } else if (m.method === 'Runtime.executionContextsCleared') {
    dropSession(agent, sid);
  } else if (m.method === 'Target.detachedFromTarget' && typeof m.params?.sessionId === 'string') {
    dropSession(agent, m.params.sessionId);
  }
}

/** One of the agent's commands on its way to Chromium under its own id: an evaluation that names
 *  an execution context (liveScope.ts namedContext: how Playwright and Puppeteer set a context
 *  up) is noted by session and command id, so that if its answer is withheld (a handoff began
 *  while it ran), the context it named, and only that one, is announced again. Parsed only when
 *  its text names both an evaluation and a context; nothing longer than Chromium's own ids is
 *  noted (namedContext); its answer settles it (settleInflight), a withheld one takes it, and at
 *  most INFLIGHT_MAX are kept, the latest. A spelling the text test misses (a JSON escape) is not
 *  noted, and its context is not announced again: nothing is decided on the text but whether to
 *  parse. */
function noteInflight(agent: AgentState, t: string) {
  if (!(t.includes('"Runtime.evaluate"') || t.includes('"Runtime.callFunctionOn"'))) return;
  if (!(t.includes('"contextId"') || t.includes('"uniqueContextId"') || t.includes('"executionContextId"'))) return;
  const m = parseMessage(t);
  const named = namedContext(m);
  if (!named || !Number.isSafeInteger(m.id)) return;
  const k = contextKey(named.sessionId ?? '', m.id);
  agent.inflight.delete(k);
  if (agent.inflight.size >= INFLIGHT_MAX) agent.inflight.delete(agent.inflight.keys().next().value!);
  agent.inflight.set(k, named);
}

/** The execution context `which` names, announced again (Runtime.executionContextCreated as
 *  Chromium announced it, judged as any event of the handoff), if it still exists: right after a
 *  refused evaluation that named it, or after the withheld answer to one sent before the handoff
 *  (noteInflight). Playwright keeps the outcome of the evaluate that sets a context up for the
 *  context's life (liveScope.ts RefusedContext); the announcement replaces the context with a
 *  fresh one, so the refusal is reported once and the next evaluate, during the handoff or after
 *  it, sets the context up again, with no reconnect and no navigation. Playwright dispatches
 *  each CDP message in a task of its own (setImmediate), so the refusal has settled before the
 *  announcement is read. Only that context: a replaced context takes the handles Playwright
 *  made in it (an ElementHandle the agent kept) with it. A worker's context Playwright reads once
 *  (session.once), so a worker keeps a refused set-up until it restarts. */
function announceAgain(ws: Ws, agent: AgentState, which: RefusedContext, block: HandoffBlock) {
  const sid = which.sessionId ?? '';
  const c = which.contextId !== undefined ? agent.contexts.get(contextKey(sid, which.contextId))?.context
    : [...agent.contexts.values()].find((v) => v.sessionId === sid && v.context.uniqueId === which.uniqueContextId)?.context;
  if (!c) return;
  const event = { method: 'Runtime.executionContextCreated', params: { context: structuredClone(c) }, ...(sid ? { sessionId: sid } : {}) };
  const out = judgeEvent(event, JSON.stringify(event), block);
  if (out !== null) { try { ws.send(out); } catch { /* closed */ } }
}

/** A message either way with no hold on the agent's connection: the record of contexts announced
 *  again during the last hold is done with, so a hold that comes back under the same id (as a
 *  fence's does) announces again. */
function unheld(agent: AgentState) {
  if (agent.announcedIn === undefined) return;
  agent.announced.clear();
  agent.announcedIn = undefined;
}

/** A withheld answer (parsed): if it answers an evaluation that named a context (noteInflight),
 *  that context announced again, at most once per context during the hold, however many answers
 *  to it are withheld. */
/** Chromium writes an answer as {"id":N,...} with ,"sessionId":"S"} last on a session's: read
 *  from the text so a plain answer is not parsed for this. A miss leaves a note to be pushed out
 *  by later ones. */
const ANSWER_ID = /^\{"id":(\d{1,15}),/;
const ANSWER_SESSION = /,"sessionId":"([^"\\]{1,64})"\}$/;
function settleInflight(agent: AgentState, text: string) {
  if (!agent.inflight.size) return;
  const id = ANSWER_ID.exec(text);
  if (!id) return;
  agent.inflight.delete(contextKey(ANSWER_SESSION.exec(text.slice(-96))?.[1] ?? '', Number(id[1])));
}

function announceWithheld(ws: Ws, agent: AgentState, o: any, gateId: string) {
  const k = contextKey(typeof o.sessionId === 'string' ? o.sessionId : '', o.id);
  const named = Number.isSafeInteger(o.id) ? agent.inflight.get(k) : undefined;
  if (!named) return;
  agent.inflight.delete(k);
  if (agent.announcedIn !== gateId) { agent.announced.clear(); agent.announcedIn = gateId; }
  const once = JSON.stringify([named.sessionId ?? '', named.contextId, named.uniqueContextId]);
  if (agent.announced.has(once) || agent.announced.size >= INFLIGHT_MAX) return;
  agent.announced.add(once);
  announceAgain(ws, agent, named, 'all');
}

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

/** What holds an agent's connection, and how it reads: the handoff active on its browser, or,
 *  while this process is fenced, a hold of its own under block "all". */
type Hold = Gate & { who: string; again: string };
function agentHold(sbxId: string): Hold | undefined {
  const g = activeGate(sbxId);
  const now = Date.now();
  const fence = fenced(now);
  if (g) {
    const who = `a person has control of this browser (handoff ${g.id})`;
    // Fenced, the handoff known here may have ended and a stricter one started since: block "all".
    return { id: g.id, block: fence ? 'all' : g.block, who, again: 'once it ends', held: `${who}; retry once it ends` };
  }
  if (!fence) return undefined;
  const who = 'this control plane cannot rule out that a person has control of this browser: ' + (retired
    ? 'it is shutting down and no longer reads the handoffs, so it holds every agent'
    : (lastReadAt ? `its last read of the handoffs that landed was sent ${((now - lastReadAt) / 1000).toFixed(1)} s ago` : 'it has no read of the handoffs yet')
      + ' (its database is not answering), so it holds every agent until a read lands');
  return { id: 'unconfirmed', block: 'all', who, again: 'in a few seconds', held: `${who}; retry in a few seconds` };
}

/** An agent's client: Chromium's messages as they came, but while a handoff is active (or this
 *  process is fenced), through liveScope.ts gateEvent. Its execution contexts are tracked either
 *  way (trackContexts). A dropped message counts as delivered (1 byte), as on a live link.
 *  Under block "all" a screencast frame (one the agent started before the handoff, or Playwright's
 *  video) is dropped and acked by the relay, so Chromium keeps its stream going for after. The
 *  answers to the relay's own acks never reach the agent, during the handoff or after it. */
function agentClient(ws: Ws, own: Own, agent: AgentState) {
  return {
    data: ws.data,
    send: (msg: string | Uint8Array) => {
      const gate = agentHold(ws.data.sbxId);
      // Chromium sends text. A binary message is judged as the text it carries, as a live link's
      // are (cdpMessage): passed on as it came, it would skip the gate.
      const m = typeof msg === 'string' ? msg : text(msg);
      trackContexts(agent, m);
      if (!gate) unheld(agent);
      // An answer settles a noted evaluation; under block "all" it is withheld first (announceWithheld takes its note).
      if (gate?.block !== 'all') settleInflight(agent, m);
      if (!gate && !own.pending.size && !own.remap.size) return ws.send(msg);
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
        if (o !== undefined && o.method === undefined && o.id !== undefined) {
          const sent = ws.send(withheld(o, gate));
          // It may be the evaluate that set a context up (one in flight when the handoff began).
          announceWithheld(ws, agent, o, gate.id);
          return sent;
        }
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
      if (live.guard && !live.guard.acked) return guardAck(ws, live, typeof m === 'string' ? parseMessage(m) : undefined);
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

/** The guest's limit for a link limited to origins (guest/origin-guard.cjs), asked for in the
 *  upstream request's query (the edge strips only the preview token): any the client put there is
 *  dropped, and the link's own rules, from its signed token, go in their place. */
export function limitUpstream(url: URL, link: LiveClaims): void {
  for (const k of [...url.searchParams.keys()]) if (k.toLowerCase() === originGuard.PARAM) url.searchParams.delete(k);
  if (link.a?.length) url.searchParams.set(originGuard.PARAM, link.a.join(','));
}

/** A limited link's first message from the guest must be its guard's `Platinum.originGuard`, naming
 *  exactly the link's rules: until then none of the client's messages go on (they are held, as for
 *  discovery). Anything else first is a guest whose proxy does not limit links (it predates them, or
 *  ignored the query): the link closes, and never runs unlimited. Counts as delivered (1 byte). */
function guardAck(ws: Ws, live: LiveState, m: any): number {
  const got = m?.method === 'Platinum.originGuard' && Array.isArray(m.params?.origins) ? m.params.origins.join(',') : null;
  if (got !== live.guard!.want) {
    closeWs(ws, 1011, 'live link: this browser cannot limit a live link to origins (its CDP proxy predates allowed_origins); create a new browser');
    return 1;
  }
  live.guard!.acked = true;
  return 1;
}

/** What the edge leg delivers a display stream's guest messages to: RFB through the session (what
 *  it lets through goes to the viewer, and client bytes it held for this step go to the guest). A
 *  text frame is dropped. A message that sends nothing counts as delivered (1 byte), so the leg
 *  does not take it for a dead client. */
function screenClient(ws: Ws, screen: ScreenState) {
  return {
    data: ws.data,
    send: (m: string | Uint8Array) => {
      if (typeof m === 'string') return 1;
      if (!screen.greeted) { screen.greeted = true; clearTimeout(screen.timer); }
      return screenFromGuest(ws, screen, bytesOf(m));
    },
    close: (code?: number, reason?: string) => ws.close(code, reason),
    getBufferedAmount: () => ws.getBufferedAmount(),
  };
}

const NO_BYTES = new Uint8Array(0);

/** The display's bytes through the session: what it lets through goes on, and what one call left
 *  unparsed (RfbOut.more, RFB_SLICE_STEPS) is parsed at the next turn of the event loop, before
 *  anything the display sends later, so a flood never holds the loop for long. */
function screenFromGuest(ws: Ws, screen: ScreenState, bytes: Uint8Array): number {
  const v = screen.rfb.fromServer(bytes);
  if (v.toServer.length) forwardSandboxProxyMessage(ws, concatBytes(v.toServer));
  const sent = v.toClient.length ? ws.send(concatBytes(v.toClient)) : 1;
  if (v.close) closeWs(ws, v.close.code, v.close.reason);
  else if (v.more && !screen.later) {
    screen.later = setImmediate(() => { screen.later = undefined; if (ws.readyState === 1) screenFromGuest(ws, screen, NO_BYTES); });
  }
  return sent;
}

/** One WebSocket message from a viewer at most: RFB client messages are a few bytes. */
export const SCREEN_MESSAGE_MAX = 64 << 10;

/** A display stream's client message: through the session; what it lets through goes on. */
function screenMessage(ws: Ws, screen: ScreenState, message: string | Buffer | ArrayBuffer | Uint8Array) {
  if (typeof message === 'string') { closeWs(ws, 1003, 'display stream: RFB is binary'); return; }
  const b = bytesOf(message);
  if (b.length > SCREEN_MESSAGE_MAX) { closeWs(ws, 1009, `display stream: a message over ${SCREEN_MESSAGE_MAX} bytes`); return; }
  const v = screen.rfb.fromClient(b);
  if (v.toServer.length) forwardSandboxProxyMessage(ws, concatBytes(v.toServer));
  if (v.close) closeWs(ws, v.close.code, v.close.reason);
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
    const isWeb = live.policy?.webTarget ?? filter.webTarget;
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
  const policy = live.policy;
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
  if (tag.screen) { screenMessage(ws, tag.screen, message); return true; }
  if (tag.live) {
    const t = text(message);
    // Decided on the parsed message, never on its text (parseMessage).
    const m = parseMessage(t);
    // The page's own calls never reach Chromium: they need no discovery first.
    if (platinumMethod(ws, tag.live, m)) return true;
    if (!tag.live.ready) { tag.live.held.push(t); return true; }
    if (holdInput(ws, tag.live, t, m)) return true;
    liveCommand(ws, tag.live, t, m);
    return true;
  }
  const t = text(message);
  // Fenced with no handoff known (no read landed yet: a cold process, or one that went idle as the
  // agent reconnected): its commands wait for the read this process is making, in order, rather than
  // be refused for a moment's ignorance (Prod 2026-12-05: 2 of 12 reconnects within a second of a
  // close refused Browser.setDownloadBehavior, which agent-browser and Playwright send on connect).
  if (tag.agent && (tag.agent.waiting || agentWaits(ws.data.sbxId))) return waitForRead(ws, tag, t);
  return agentCommand(ws, tag, t);
}

/** An agent's command judged by what holds its browser now: false when nothing does (the gateway
 *  forwards it as it came), true when handled here (forwarded as the hold lets, or answered). */
function agentCommand(ws: Ws, tag: CdpTag, t: string): boolean {
  const gate = agentHold(ws.data.sbxId);
  // What goes on to Chromium under the agent's own id is noted (noteInflight): all of it with no
  // hold (the gateway forwards it), and what block "input" lets through. Under block "all"
  // evaluations are refused, and what goes on does under ids of the relay's.
  if (!gate) { if (tag.agent) { unheld(tag.agent); noteInflight(tag.agent, t); } return false; }
  const v = gateCommand(t, gate, tag.agent?.gate);
  if ('reply' in v) {
    try { ws.send(v.reply); } catch { /* closed */ }
    if (v.context && tag.agent) announceAgain(ws, tag.agent, v.context, gate.block);
    return true;
  }
  if (gate.block === 'all') { forwardSandboxProxyMessage(ws, remapped(tag.own, v.forward)); return true; }
  if (tag.agent) noteInflight(tag.agent, v.forward);
  forwardSandboxProxyMessage(ws, v.forward);
  return true;
}

/** This process is fenced only for want of a read it is able to make: reading (not retired, the poll
 *  on) and no handoff known for this browser (a known one holds the agent as it always did). */
const agentWaits = (sbxId: string) => pollingOn && !retired && fenced() && !activeGate(sbxId);

/**
 * An agent's command that meets agentWaits waits, with every command after it, for a read of the
 * handoffs to land, at most agentWaitMs, then all are judged in order as they would have been (a read
 * that shows a handoff holds them under it; none landing refuses them as fenced, as before). Past
 * AGENT_WAIT_MAX commands or AGENT_WAIT_BYTES waiting, one is refused as fenced at once.
 */
function waitForRead(ws: Ws, tag: CdpTag, t: string): true {
  const agent = tag.agent!;
  if (agent.waiting && (agent.waiting.msgs.length >= AGENT_WAIT_MAX || agent.waiting.bytes + t.length > AGENT_WAIT_BYTES)) {
    const gate = agentHold(ws.data.sbxId);
    const v = gate && gateCommand(t, gate, agent.gate);
    if (v && 'reply' in v) { try { ws.send(v.reply); } catch { /* closed */ } }
    return true;
  }
  if (agent.waiting) { agent.waiting.msgs.push(t); agent.waiting.bytes += t.length; return true; }
  const waiting = agent.waiting = { msgs: [t], bytes: t.length };
  const until = Date.now() + agentWaitMs;
  void (async () => {
    while (agentWaits(ws.data.sbxId) && Date.now() < until && ws.readyState === 1) {
      const before = lastReadAt;
      await Promise.race([pollOnce(), sleep(Math.max(0, until - Date.now()))]);
      if (lastReadAt === before) await sleep(Math.min(100, Math.max(0, until - Date.now())));
    }
    // Judged in order; a command that comes meanwhile queues behind them until the last is judged.
    while (waiting.msgs.length) {
      const m = waiting.msgs.shift()!;
      if (ws.readyState !== 1) break;
      if (!agentCommand(ws, tag, m)) forwardSandboxProxyMessage(ws, m);
    }
    agent.waiting = undefined;
  })().catch((e) => { agent.waiting = undefined; console.warn('[browsers] live: an agent\'s wait for a read failed:', (e as Error).message); });
  return true;
}

/** A live link's command (parsed as `m`), judged by its scope: forwarded, or answered here. */
function liveCommand(ws: Ws, live: LiveState, t: string, m: any) {
  if (clientDiscovery(ws, live, m)) return;
  // A mode this process has no policy for takes nothing (never the restricted filter's own default).
  const policy = live.policy;
  if (!policy) {
    send(ws, { id: Number.isSafeInteger(m?.id) ? m.id : 0, error: { code: -32601, message: `this live link's mode (${String(live.link.m)}) takes no command here` } });
    return;
  }
  // No id reused on a session while a still under it waits for its answer: the first answer with
  // that id would otherwise be taken for the still's (Chromium takes duplicate ids).
  if (m && Number.isSafeInteger(m.id) && live.stills.has(stillKey(m.sessionId, m.id))) {
    send(ws, { id: m.id, ...(typeof m.sessionId === 'string' ? { sessionId: m.sessionId } : {}),
      error: { code: -32600, message: `id ${m.id} is still waiting for its answer on this session; use another` } });
    return;
  }
  const v = filter.command(t, live.sessions, live.st, policy);
  if (v.forward !== undefined && IMAGE_METHODS.has(m?.method) && typeof m?.sessionId === 'string' && Number.isSafeInteger(m.id)) {
    if (live.stills.size >= 4096) live.stills.delete(live.stills.keys().next().value!);
    live.stills.set(stillKey(m.sessionId, m.id), m.sessionId);
  }
  if (v.forward !== undefined) forwardSandboxProxyMessage(ws, v.forward);
  else try { ws.send(v.reply!); } catch { /* closed */ }
}

/** What a control link sends that a view link cannot: the person's hands (input, a tab to the
 *  front, a reload, a dialog's answer) and the history read. Derived, so a method added to the
 *  control scope is held too. */
const HANDS = new Set(CONTROL_METHODS.filter((x) => !VIEW_METHODS.includes(x)));
/** Held input past this many messages, or bytes, is refused (a client sending without reading).
 *  A person's input is under 1 KiB a message. Mouse moves do not count: consecutive ones are one. */
const INPUT_HELD_MAX = 1024;
const INPUT_HELD_MAX_BYTES = 256 << 10;

/** When this process's own clock opens a handoff's input: input_at, and with the poll on, localSlackMs
 *  after it (the database says when, before that: opened). */
const localOpenAt = (g: HandoffRecord) => handoffInputAt(g) + (pollingOn ? localSlackMs : 0);
/** A handoff's control links take input: the database said so (opened: every other process acked
 *  it, or its clock is past input_at), or this process's clock is past localOpenAt. */
const inputOpen = (g: HandoffRecord) => opened.has(g.id) || Date.now() >= localOpenAt(g);
/** A pointer move with no button down (a drag keeps every point of its path). */
const isMove = (m: any) => m?.method === 'Input.dispatchMouseEvent' && m.params?.type === 'mouseMoved'
  && (m.params.button ?? 'none') === 'none' && !m.params.buttons;

/**
 * A handoff's first moments: a control link's input, and a drive link's (the dashboard's viewer), waits
 * here until the handoff's input opens (inputOpen; the invariant at the top), by when every control-plane process has read the
 * handoff or holds every agent it has (fenced); before it, an agent connected through another
 * process could still see what the person types, as frames, console messages and Network events.
 * It then goes on in the order it came, each judged by the scope as it goes. Once one is held,
 * every command after it waits behind it (a detach must not overtake the keys before it), but the
 * screencast's frame acks: watching goes on. A mouse move with no button down right after another
 * takes its place (the one replaced is answered as done), so a moving pointer cannot fill the queue;
 * a drag keeps every point. A drive link's own calls (open, close or move a tab) are not hands: they
 * wait only behind held input. Held for
 * one handoff: if that one ends first, what waited for it is refused, never sent. True when `m` was
 * held (or refused: too much held).
 */
function holdInput(ws: Ws, live: LiveState, t: string, m: any): boolean {
  if (!live.input.length) {
    if ((live.link.m !== 'control' && live.link.m !== 'drive') || typeof m?.method !== 'string' || !HANDS.has(m.method)) return false;
    const gate = activeGate(live.link.s);
    if (!gate || inputOpen(gate)) return false;
    live.inputFor = gate.id;
    if (!holds.has(gate.id)) holds.set(gate.id, { since: Date.now(), checks: 0, failed: 0, due: false, waitingOn: [] });
  } else if (m?.method === 'Page.screencastFrameAck') return false;
  const bytes = Buffer.byteLength(t);
  const move = isMove(m);
  if (move && live.lastMove) {
    const prevText = live.input[live.input.length - 1]!;
    const prev = parseMessage(prevText);
    const delta = bytes - Buffer.byteLength(prevText);
    if (prev?.sessionId === m.sessionId && live.inputBytes + delta <= INPUT_HELD_MAX_BYTES) {
      live.input[live.input.length - 1] = t;
      live.inputBytes += delta;
      send(ws, { id: Number.isSafeInteger(prev?.id) ? prev.id : 0, result: {}, ...(typeof prev?.sessionId === 'string' ? { sessionId: prev.sessionId } : {}) });
      return true;
    }
  }
  if ((!move && live.input.length - live.inputMoves >= INPUT_HELD_MAX) || live.inputBytes + bytes > INPUT_HELD_MAX_BYTES) {
    const gate = activeGate(live.link.s);
    const until = gate && gate.id === live.inputFor ? ` until ${new Date(handoffInputAt(gate)).toISOString()} at the latest` : '';
    refuse(ws, m, `a handoff is taking control of this browser, input waits${until}, and too much is waiting; send it again then`);
    return true;
  }
  live.input.push(t);
  live.inputBytes += bytes;
  if (move) live.inputMoves++;
  live.lastMove = move;
  armInput(ws, live);
  return true;
}

/** Nothing held any more. */
function clearHeld(live: LiveState) {
  live.input.length = 0;
  live.inputBytes = 0;
  live.inputMoves = 0;
  live.lastMove = false;
  live.inputFor = undefined;
}

const refuse = (ws: Ws, m: any, why: string) => send(ws, {
  id: Number.isSafeInteger(m?.id) ? m.id : 0, error: { code: -32000, message: `${m?.method} is refused: ${why}` },
  ...(typeof m?.sessionId === 'string' ? { sessionId: m.sessionId } : {}),
});

/** Held input goes on once the database allows it (watchAcks), or at localOpenAt (a timer). */
function armInput(ws: Ws, live: LiveState) {
  if (live.inputTimer) return;
  const gate = activeGate(live.link.s);
  const mine = gate && gate.id === live.inputFor && !inputOpen(gate) ? gate : undefined;
  const wait = mine ? Math.max(0, localOpenAt(mine) - Date.now()) : 0;
  live.inputTimer = setTimeout(() => { live.inputTimer = undefined; releaseInput(ws, live); }, wait);
  live.inputTimer.unref?.();
  if (mine) watchAcks(live.link.s, mine.id);
}

const waitsFor = (id: string) => fitWaits.has(id) || [...sockets].some((ws) => { const l = tagOf(ws)?.live; return !!l && l.inputFor === id && l.input.length > 0; });
let ackCheckWarnedAt = 0;

/**
 * While input waits for a handoff, the database's say every ACK_CHECK_MS (the first at once), on the
 * relay's other client (acksAllow: the handoff's row and the acks). Once it allows it, the input
 * opens on this process and every link's held input goes on. The row's own written_at and
 * input_at are taken from the same answer, so a record this process read before they were written
 * still opens. A row that is no longer this handoff's (another took it, or it ended) refuses what
 * waited, as its end does. Stops when nothing waits, the input opened, or the handoff ended. Off
 * with the poll.
 */
function watchAcks(sbx: string, id: string) {
  if (!pollingOn || watching.has(id)) return;
  watching.add(id);
  void (async () => {
    try {
      for (;;) {
        const gate = activeGate(sbx);
        if (!gate || gate.id !== id || inputOpen(gate) || !waitsFor(id)) return;
        let v: Awaited<ReturnType<typeof acksAllow>> | null = null;
        const h = holds.get(id);
        try { v = await acksAllow(sbx, id); } catch (e) {
          if (h) h.failed++;
          if (Date.now() - ackCheckWarnedAt > 10_000) { ackCheckWarnedAt = Date.now(); console.warn('[browsers] live: ack check failed:', (e as Error).message); }
        }
        // The rows a check waited on, the last time any did: the process that held the input.
        if (h) { h.checks++; if (v) { h.due = v.due === true; if (v.waitingOn?.length) h.waitingOn = v.waitingOn; } }
        const cur = activeGate(sbx);
        if (v?.gone && cur?.id === id) {
          // The row is another handoff's now, or this one ended: what waited for it never goes.
          for (const ws of [...sockets]) {
            const live = tagOf(ws)?.live;
            if (live && live.inputFor === id && live.input.length) refuseInput(ws, live, `the handoff it waited for (${id}) ended before it took control`);
          }
          return;
        }
        if (v && cur?.id === id) {
          if (v.writtenAt && v.inputAt && (cur.written_at !== v.writtenAt || cur.input_at !== v.inputAt)) {
            started({ ...cur, written_at: v.writtenAt, input_at: v.inputAt });
          }
          if (v.allow) {
            opened.add(id);
            for (const ws of [...sockets]) {
              const live = tagOf(ws)?.live;
              if (!live || live.inputFor !== id || !live.input.length) continue;
              clearTimeout(live.inputTimer);
              live.inputTimer = undefined;
              releaseInput(ws, live);
            }
            return;
          }
        }
        await new Promise((r) => { const t = setTimeout(r, ACK_CHECK_MS); t.unref?.(); });
      }
    } finally { watching.delete(id); }
  })();
}

/** Held input that will not go: each message answered with why, none sent. */
function refuseInput(ws: Ws, live: LiveState, why: string) {
  clearTimeout(live.inputTimer);
  live.inputTimer = undefined;
  if (live.inputFor) noteHeld(live.inputFor, `refused (${why})`);
  const held = live.input.splice(0);
  clearHeld(live);
  for (const t of held) refuse(ws, parseMessage(t), `${why}; it was not sent`);
}

/** Once the input opens: the held input goes on, in order. A connection gone takes it with it; a
 *  handoff that ended first (or was replaced) refuses it; one whose input has not opened (input_at
 *  moved later) holds it on. */
function releaseInput(ws: Ws, live: LiveState) {
  if (ws.readyState >= 2) { clearHeld(live); return; }
  const gate = activeGate(live.link.s);
  if (!gate || gate.id !== live.inputFor) { refuseInput(ws, live, `the handoff it waited for (${live.inputFor}) ended before it took control`); return; }
  if (!inputOpen(gate)) { armInput(ws, live); return; }
  const held = live.input.splice(0);
  clearHeld(live);
  noteHeld(gate.id, 'sent');
  for (const t of held) liveCommand(ws, live, t, parseMessage(t));
}

/**
 * The live page's own calls, answered here and never sent to Chromium:
 *   Platinum.getLiveInfo      the link's mode and expiry, the handoff, if any, and whether the
 *                             browser streams its display (`screen`: the same token on SCREEN_PATH)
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
        mode: link.m, link_id: link.k, browser_id: link.b, expires_at: new Date(link.x * 1000).toISOString(), origin_rules: link.a ?? null,
        handoff: handoffInfo(gate), own_handoff: !!link.h && gate?.id === link.h, screen: live.screen,
        // Whether Platinum.fitWindow may be asked here (it is still judged when asked: the handoff, the tab).
        fit_window: link.m !== 'view' && !live.headful && browserFitWindowEnabled(link.o),
      },
    });
    return true;
  }
  if (m.method === 'Platinum.completeHandoff') {
    const result: HandoffResult = m.params?.result === 'failed' ? 'failed' : 'done';
    const note = typeof m.params?.note === 'string' ? m.params.note : undefined;
    if (!link.h) { reply({ error: { code: -32601, message: 'Platinum.completeHandoff needs a handoff\'s live link' } }); return true; }
    const own = link.h;
    let status = 'ended';
    answering.add(ws);
    void endHandoff(link.s, own, result, note, { via: 'live_link' }).then(
      (r) => { if (r) status = r.status; reply(r ? { result: { id: r.id, status: r.status } } : { error: { code: -32000, message: 'this handoff has already ended' } }); },
      (e) => reply({ error: { code: -32000, message: `the handoff could not be completed: ${(e as Error).message}` } }),
    ).finally(() => {
      answering.delete(ws);
      // The answer is out: a link whose handoff is over closes now (ended() left it open for this).
      if (gates.get(link.s)?.id !== own) closeWs(ws, 1000, `handoff ${status}`);
    });
    return true;
  }
  if (m.method === 'Platinum.fitWindow') { fitWindowCall(ws, live, id, m.params); return true; }
  reply({ error: { code: -32601, message: `${m.method} is not a Platinum method` } });
  return true;
}

// ── a person's window ───────────────────────────────────────────────────────

/** The least time between two fits of one handoff's window (a window being dragged asks at most this often). */
const FIT_GAP_MS = 400;
/** By handoff: the fit running or last run (one at a time), and when the last one ended. */
const fitTurns = new Map<string, { chain: Promise<unknown>; endedAt: number }>();
/** Handoffs a Platinum.fitWindow waits on, for their input to open: their acks are read meanwhile (watchAcks). */
const fitWaits = new Set<string>();
const fitRefused = (message: string, code = -32000) => ({ error: { code, message: `Platinum.fitWindow is refused: ${message}` } });

/**
 * Platinum.fitWindow {targetId, width, height, handoff?}: the window of tab `targetId` sized so its page's
 * viewport is width x height CSS pixels (the area the person sees), within fitWindow.ts's bounds. Answered
 * {viewport, window} as the guest applied them, or refused with why; the page keeps scaling to fit then.
 * Judged here, whatever the page shows: a view link never (-32601); the org's flag; no headful browser; a
 * tab this link shows; an active handoff that is the link's own (a handoff's link), or that a drive link
 * names (`handoff`; a drive link is minted only with the org's own credentials, and the dashboard holds one).
 */
function fitWindowCall(ws: Ws, live: LiveState, id: number, p: any) {
  const no = (message: string, code?: number) => send(ws, { id, ...fitRefused(message, code) });
  const { link } = live;
  if (link.m === 'view') return no('this live link is view only', -32601);
  if (!browserFitWindowEnabled(link.o)) return no('window fitting is off for this browser\'s org');
  if (live.headful) return no('a headful browser\'s window fills its display');
  const targetId = p?.targetId, width = p?.width, height = p?.height;
  const size = (n: unknown) => Number.isSafeInteger(n) && (n as number) >= 1 && (n as number) <= 10_000;
  if (typeof targetId !== 'string' || !/^[\w-]{1,64}$/.test(targetId) || !size(width) || !size(height)) {
    return no('it takes {targetId, width, height}: a tab, and the area to fit in CSS pixels', -32602);
  }
  const t = live.infos.get(targetId);
  if (t?.type !== 'page' || !(live.policy?.webTarget ?? filter.webTarget)({ type: t.type, url: t.url })) return no('this live link shows no tab with that id');
  const gate = activeGate(link.s);
  if (!gate) return no('only a person in control fits the window, and this browser has no handoff');
  if (link.h ? link.h !== gate.id : !(link.m === 'drive' && p?.handoff === gate.id)) {
    return no(link.h ? `this link's handoff (${link.h}) is not the active one` : 'only the handoff\'s own link, or a drive link naming the active handoff (handoff), fits the window');
  }
  const q = live.fit ??= { busy: false };
  if (q.next) send(ws, { id: q.next.id, ...fitRefused('a later Platinum.fitWindow replaced it') });
  q.next = { id, targetId, width, height, handoff: gate.id };
  if (!q.busy) void runFits(ws, live);
}

/** A link's fits, one at a time, each answered as it ends. */
async function runFits(ws: Ws, live: LiveState) {
  const q = live.fit!;
  q.busy = true;
  try {
    while (q.next && ws.readyState === 1) {
      const c = q.next;
      q.next = undefined;
      const answer = await fitOnce(ws, live, c).catch((e) => fitRefused(`the window could not be fitted: ${(e as Error).message}`));
      send(ws, { id: c.id, ...answer });
    }
  } finally { q.busy = false; }
}

async function fitOnce(ws: Ws, live: LiveState, c: FitCall): Promise<object> {
  const sbx = live.link.s;
  // The person's input opens first: until every control plane holds the agent, a window that moves could
  // move under an agent still acting (holdInput). The acks are read meanwhile, as for held input.
  fitWaits.add(c.handoff);
  let g: HandoffRecord | undefined;
  try {
    for (;;) {
      g = activeGate(sbx);
      if (!g || g.id !== c.handoff || ws.readyState !== 1) return fitRefused(`the handoff (${c.handoff}) ended before its input opened`);
      if (inputOpen(g)) break;
      watchAcks(sbx, g.id);
      await sleep(ACK_CHECK_MS);
    }
  } finally { fitWaits.delete(c.handoff); }
  // One at a time per handoff, FIT_GAP_MS apart at least (two links of one person, a window being dragged).
  const handoff = g.id;
  const turn = fitTurns.get(handoff) ?? { chain: Promise.resolve(), endedAt: 0 };
  const run = turn.chain.then(async () => {
    const wait = turn.endedAt + FIT_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    // On the handoff's row before every fit, on whichever process: markHandoffFitted matches only an active
    // handoff, so a fit that comes after the end (read here or not yet) is refused, and whichever process ends
    // it puts the window back first.
    if (ws.readyState !== 1) return fitRefused('the link closed');
    if (!(await markHandoffFitted(sbx, handoff))) return fitRefused(`the handoff (${handoff}) has ended`);
    const gate = activeGate(sbx);
    const out = await fitWindow(sbx, { handoff, ms: Date.parse((gate?.id === handoff ? gate : g!).expires_at) - Date.now(), targetId: c.targetId, width: c.width, height: c.height });
    return 'refused' in out ? fitRefused(out.refused) : { result: out };
  }).finally(() => { turn.endedAt = Date.now(); });
  turn.chain = run.catch(() => undefined);
  fitTurns.set(handoff, turn);
  if (fitTurns.size > 4096) fitTurns.delete(fitTurns.keys().next().value!);
  return run;
}

/** Tests: what this process knows, and a way to start clean. */
export const _test = {
  gates, sockets, pollOnce, started, ended, revoked, sweep, opened, ackKey, acksAllow, closeStreamsOff,
  contextBudget: () => contextBudget.diagnostics(),
  orgContextBudget: () => orgContextBudget.diagnostics(),
  FENCE_AFTER_MS, ACK_GAP_MS, STALE_ACK_MS,
  /** This process has just read the handoffs. */
  markFresh() { lastReadAt = Date.now(); },
  setLastReadAt(t: number) { lastReadAt = t; },
  lastReadAt: () => lastReadAt,
  setAckSentAt(t: number) { ackSentAt = t; },
  ackSentAt: () => ackSentAt,
  /** The last ack write committed at `t` (both clocks). */
  setAcked(t = Date.now()) { ackedAt = new Date(t).toISOString(); ackSentAt = t; wroteRow = true; },
  ackedAt: () => ackedAt,
  /** The round of after-the-poll work running now, if any. */
  tidied: () => tidying ?? Promise.resolve(),
  /** Every client the relay makes is made by `f` (behind the watchdog); null: the real ones. */
  setRawDb(f: ((role: string) => Raw) | null) { rawFactory = f ?? makeRaw; pollClient = null; sideClient = null; },
  setWatchdogMs(ms: number) { watchdogMs = ms; },
  setLocalSlackMs(ms: number) { localSlackMs = ms; },
  fenced: () => fenced(),
  /** As when the last CDP connection closes. */
  goIdle: () => step(goIdle),
  /** Both of the relay's clients (a fake that is slow or fails, with no watchdog); null: the real ones. */
  setPollDb(c: Exec | null) { pollClient = c; sideClient = c; },
  /** A client made as the relay's own are (without the watchdog), for a test's wrapper around it. */
  makePollDb: () => makeRaw('test').db,
  setDiscoveryStartMs(ms: number) { discoveryStartMs = ms; },
  setAgentWaitMs(ms: number) { agentWaitMs = ms; },
  setHoldMs(ms: number) { holdMs = ms; },
  setScreenGreetingMs(ms: number) { screenGreetingMs = ms; },
  /** Off: nothing is read from the database (a test that sets the handoffs itself). */
  setPolling(on: boolean) { pollingOn = on; },
  reset() {
    for (const s of sockets) releaseContexts(tagOf(s)?.agent);
    gates.clear(); sockets.clear(); opened.clear(); watching.clear(); holds.clear(); fitTurns.clear(); fitWaits.clear();
    lastReadAt = 0; ackedAt = null; ackSentAt = -Infinity; wroteRow = false; gcAt = 0; steps = Promise.resolve(); retired = false;
    pollSeq = 0; seenIn.clear(); redo = false;
    pollingOn = true; discoveryStartMs = 10_000; screenGreetingMs = 10_000; holdMs = 300; polling = null; tidying = null; pollClient = null; sideClient = null; rawFactory = makeRaw;
    watchdogMs = POLL_DEADLINE_MS + 1000; localSlackMs = 5000; agentWaitMs = AGENT_WAIT_MS;
    if (timer) { clearInterval(timer); timer = null; }
    if (idleCheck) { clearTimeout(idleCheck); idleCheck = null; }
  },
};
