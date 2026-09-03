// One terminal implementation, pinned to the guest's geometry.
//
// TWO PRODUCTION BUGS ARE BEHIND THIS FILE, and the second is the reason the
// admin panel now renders components/sandbox-terminal.tsx instead of its own
// copy.
//
// 1) THE CRASH (reported 2026-09-02, www.platinum.dev/admin#workloads).
//    Clicking a compute unit's terminal replaced the whole panel with
//    "This page couldn't load". admin-app.tsx did
//    `import { FitAddon } from 'xterm-addon-fit'` — which binds the CLASS — and
//    then called `new FitAddon.FitAddon()`, a spelling that is correct only for
//    the CDN UMD global (`window.FitAddon = {FitAddon: class}`). The module
//    import shadowed it, `.FitAddon` was undefined, and the TypeError was thrown
//    inside a useEffect. A throwing effect is not caught by rendering: React
//    unmounts the tree, so one bad constructor took the entire panel.
//
// 2) THE REASON THE FIT ADDON SHOULD NOT HAVE BEEN THERE AT ALL. The in-VM agent
//    creates every PTY at a FIXED 80x24 (invm-agent pty.Setsize) and the
//    terminal WebSocket is a raw byte pipe with no resize frame. Fitting the
//    grid to the container (~128 cols in the admin modal) makes the renderer lay
//    out a stream bash formatted for 80 columns as if it were 128 — readline's
//    wrapping and cursor-up arithmetic then disagree with the screen and later
//    prompts paint over earlier output. The dashboard hit this DURING A SECURITY
//    CHECK ("a swallowed line reads as a pass") and deleted the fit addon for
//    it. Admin never picked the fix up, so fixing only the constructor would
//    have left a terminal that connects and lies.
//
// So the grid is pinned and the FONT flexes, in ONE component both surfaces use.
// What is pinned below is that the admin panel does not grow a second copy, and
// that the two properties which cost production incidents cannot come back.
//
// Run: cd apps/web && bun test test/xterm-fit-addon.test.mjs

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ADMIN = readFileSync(join(import.meta.dir, '../app/admin/admin-app.tsx'), 'utf8');
const SHARED = readFileSync(join(import.meta.dir, '../components/sandbox-terminal.tsx'), 'utf8');

/** Source with comments stripped — the code has to be right, not just described. */
const code = (s) =>
  s.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');

describe('the package shape that caused the crash', () => {
  test('xterm-addon-fit exports the class directly, so `.FitAddon` on it is undefined', async () => {
    // Pinned even though nothing imports it any more: if this ever became a
    // namespace export, the CDN-global spelling still used by
    // components/tabs/terminal-tab.tsx would be the thing that breaks, and this
    // is the cheapest place to find out.
    if (typeof globalThis.self === 'undefined') globalThis.self = globalThis;
    const mod = await import('xterm-addon-fit');
    expect(typeof mod.FitAddon).toBe('function');
    expect(mod.FitAddon.FitAddon).toBeUndefined();
  });
});

describe('admin does not carry its own terminal', () => {
  test('it renders the shared component', () => {
    const c = code(ADMIN);
    expect(c).toContain("import { SandboxTerminal } from '@/components/sandbox-terminal'");
    expect(c).toContain('SandboxTerminal');
  });

  test('it imports no xterm package at all', () => {
    // The npm imports are what made the shadowing possible. With the terminal
    // shared, this file has no reason to touch xterm — and cannot re-create the
    // bug without first re-adding an import, which fails here.
    const c = code(ADMIN);
    expect(c).not.toMatch(/from\s+'xterm'/);
    expect(c).not.toMatch(/from\s+'xterm-addon-fit'/);
  });

  test('and constructs no fit addon, under any spelling', () => {
    const c = code(ADMIN);
    expect(c).not.toMatch(/new\s+FitAddon/);
    expect(c).not.toMatch(/FitAddon\.FitAddon\s*\(/);
    expect(c).not.toMatch(/loadAddon\s*\(/);
  });
});

describe('the shared terminal keeps the two properties that were paid for', () => {
  test('the grid is pinned to the guest PTY, never fitted to the container', () => {
    const c = code(SHARED);
    expect(c).toContain('export const PTY_COLS = 80');
    expect(c).toContain('export const PTY_ROWS = 24');
    // The font flexes; the grid does not.
    expect(c).toMatch(/term\.options\.fontSize\s*=/);
    // No fit addon, by any route.
    expect(c).not.toMatch(/xterm-addon-fit/);
    expect(c).not.toMatch(/new\s+FitAddon/);
    expect(c).not.toMatch(/loadAddon\s*\(/);
  });

  test('every resize path re-pins the grid rather than resizing it', () => {
    // fitFixedGrid resizes to the FIXED constants; a call that passed anything
    // else would be the old bug wearing a new name.
    const c = code(SHARED);
    const resizes = [...c.matchAll(/\.resize\(([^)]*)\)/g)].map((m) => m[1].trim());
    expect(resizes.length).toBeGreaterThan(0);
    for (const args of resizes) expect(args).toBe('PTY_COLS, PTY_ROWS');
  });

  test('the WebSocket uses the API lane, not location.host', () => {
    // The Vercel /v1 rewrite proxies HTTP only and drops a WS upgrade, so a URL
    // built from location.host cannot connect on www.platinum.dev at all —
    // which is what admin's own copy did.
    const c = code(SHARED);
    expect(c).toContain('browserWebSocketOrigin()');
    expect(c).not.toMatch(/location\.host/);
  });

  test('it is keyed on the sandbox ID, not the object', () => {
    // Callers re-derive the sandbox from a poll, so a new object reference
    // arrives every tick; depending on it would reconnect and wipe the terminal
    // on each one.
    expect(code(SHARED)).toMatch(/\[sandboxId, token\]/);
  });
});
