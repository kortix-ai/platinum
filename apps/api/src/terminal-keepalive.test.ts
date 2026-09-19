// Fence for the terminal WebSocket keepalive (2026-07-27).
//
// Bun.serve's idleTimeout applies to WebSockets. An interactive terminal is
// legitimately silent for minutes — a TUI parked at its prompt sends and
// receives nothing — so without a keepalive the socket is closed mid-session.
// The user-visible symptom was NOT "disconnected": the client reconnected, and
// the fresh PTY's login shell printed its prompt into an xterm still parked on
// tmux's ALTERNATE screen, painting `root@box:/#` through the middle of a
// running Claude Code. Only a manual refresh cleared it.
//
// The failure is invisible in normal testing: it needs a real socket idle past
// the timeout. So the invariant is fenced at the source, in the same style as
// reconciler.stuckstart / sandbox-lifecycle-drift. The one that actually bites
// is the RELATIONSHIP — a future edit dropping idleTimeout to 20 s would
// silently reintroduce the bug with the ping still sitting there looking correct.

import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SERVER_IDLE_TIMEOUT_S } from './limits';

const SERVER = readFileSync(join(import.meta.dir, 'server.ts'), 'utf8');
const TERM_TAB = (() => {
  try {
    return readFileSync(
      join(import.meta.dir, '..', '..', 'web', 'components', 'tabs', 'terminal-tab.tsx'),
      'utf8',
    );
  } catch { return ''; }
})();

// Bun.serve's idleTimeout is either a literal or the shared constant; either
// way the value the server runs with is what the keepalive is fenced against.
const idleTimeoutSeconds = (): number => {
  const m = SERVER.match(/idleTimeout:\s*(\d+|SERVER_IDLE_TIMEOUT_S)\b/);
  expect(m, 'Bun.serve must set an explicit idleTimeout').toBeTruthy();
  return m![1] === 'SERVER_IDLE_TIMEOUT_S' ? SERVER_IDLE_TIMEOUT_S : Number(m![1]);
};

const keepAlivePeriodMs = (): number => {
  // `setInterval(..., 25_000)` — tolerate underscores and whitespace.
  const m = SERVER.match(/keepAlive\s*=\s*setInterval\([\s\S]*?,\s*([\d_]+)\s*\)/);
  expect(m, 'the WS open handler must start a keepAlive interval').toBeTruthy();
  return Number(m![1].replace(/_/g, ''));
};

test('the terminal WS pings well inside the server idle timeout', () => {
  const idleMs = idleTimeoutSeconds() * 1000;
  const period = keepAlivePeriodMs();
  expect(period).toBeGreaterThan(0);
  // Strictly less is not enough: one dropped/late ping must not reach the
  // timeout, so require at least two pings per idle window.
  expect(period * 2).toBeLessThanOrEqual(idleMs);
});

test('the keepalive is a PING, never data written into the PTY', () => {
  const m = SERVER.match(/keepAlive\s*=\s*setInterval\(([\s\S]*?)\},\s*[\d_]+\s*\)/);
  expect(m, 'keepAlive interval body must be findable').toBeTruthy();
  const body = m![1];
  expect(body.includes('ws.ping()'), 'keepalive must use ws.ping()').toBe(true);
  // ws.send() here would inject bytes into the user's shell — they would appear
  // as typed characters at the prompt.
  expect(/ws\.send\(/.test(body), 'keepalive must NEVER ws.send() into the PTY').toBe(false);
});

test('the keepalive interval is cleared when the socket closes', () => {
  const i = SERVER.indexOf('close(ws, code, reason)');
  expect(i, 'the ws close handler must exist').toBeGreaterThan(-1);
  const seg = SERVER.slice(i, i + 900);
  expect(/clearInterval\(/.test(seg), 'close() must clearInterval the keepalive').toBe(true);
  // It must be cleared BEFORE the sandbox-proxy early return, or that path leaks
  // one interval per closed connection and pins the socket forever.
  const clearAt = seg.indexOf('clearInterval(');
  const earlyReturn = seg.indexOf("kind === 'sandbox-proxy'");
  if (earlyReturn > -1) {
    expect(clearAt).toBeLessThan(earlyReturn);
  }
});

test('a reconnect resets the terminal before the new session writes', () => {
  if (!TERM_TAB) return; // web app not present in this checkout — server fences still ran
  const i = TERM_TAB.indexOf('ws.onopen');
  expect(i, 'terminal-tab must have a ws.onopen').toBeGreaterThan(-1);
  const seg = TERM_TAB.slice(i, i + 1200);
  // Guarded on a RECONNECT (tries > 0) — a first connect has nothing to clear,
  // and resetting unconditionally would fight the ready-cover on open.
  expect(/tries\s*>\s*0[\s\S]*?reset\(\)/.test(seg),
    'reconnect must reset() the xterm so init noise cannot land on tmux alt screen').toBe(true);
});
