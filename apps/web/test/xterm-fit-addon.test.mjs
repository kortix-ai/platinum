// The admin terminal must not reach for a global that its own imports shadow.
//
// REPORTED FROM PRODUCTION, 2026-09-02, www.platinum.dev/admin#workloads:
// clicking a compute unit's terminal replaced the whole panel with
// "This page couldn't load. Reload to try again, or go back."
//
// The lazy admin-terminal.tsx does `import { FitAddon } from 'xterm-addon-fit'` — which binds
// the CLASS — and TerminalModal then called `new FitAddon.FitAddon()`. That
// spelling is correct only for the CDN UMD global, where the script assigns
// `window.FitAddon = {FitAddon: class}`; components/tabs/terminal-tab.tsx still
// consumes it that way, through an explicit `W.FitAddon`. With the module
// import in scope the bare identifier wins, `.FitAddon` is undefined, and the
// call throws
//
//   TypeError: FitAddon.FitAddon is not a constructor
//
// inside useEffect. A throwing effect is not caught by rendering: React unmounts
// the tree, and /admin has no error.tsx, so one bad constructor took the entire
// admin panel down instead of failing the modal.
//
// Two things are pinned here, because either alone would let it back in:
//   1. the PACKAGE's real export shape, so a future major that changes it is
//      caught rather than silently re-breaking the CDN consumers;
//   2. the CALL SITE, so nobody re-introduces the shadowed spelling — the
//      runtime failure only shows up on a page behind OAuth that no test opens.
//
// Run: cd apps/web && bun test test/xterm-fit-addon.test.mjs

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ADMIN = readFileSync(join(import.meta.dir, '../app/admin/admin-terminal.tsx'), 'utf8');
const TAB = readFileSync(join(import.meta.dir, '../components/tabs/terminal-tab.tsx'), 'utf8');

/** Source with comments stripped — the call has to be fixed, not just described. */
const code = (s) =>
  s.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');

describe('xterm-addon-fit exports the class directly', () => {
  test('the package has a single named export that IS the constructor', async () => {
    // xterm-addon-fit@0.8.0's UMD touches `self` at evaluation time, which is
    // also why the terminal is loaded only inside the client-only admin app.
    if (typeof globalThis.self === 'undefined') globalThis.self = globalThis;
    const mod = await import('xterm-addon-fit');
    expect(typeof mod.FitAddon).toBe('function');
    // The exact mistake: the class has no `.FitAddon` property.
    expect(mod.FitAddon.FitAddon).toBeUndefined();
  });
});

describe('admin terminal constructs the fit addon from its import', () => {
  test('it does NOT use the shadowed FitAddon.FitAddon spelling', () => {
    const c = code(ADMIN);
    // Any `FitAddon.FitAddon` here must be reached through an explicit global
    // (window./W.), never as a bare identifier that the import shadows.
    const bare = [...c.matchAll(/(^|[^.\w])FitAddon\.FitAddon\s*\(/g)];
    expect(
      bare.length === 0 ? 'none' : `bare FitAddon.FitAddon( at ${bare.length} site(s)`,
    ).toBe('none');
  });

  test('it constructs the imported class', () => {
    expect(code(ADMIN)).toContain('new FitAddon()');
  });

  test('and it still imports that class', () => {
    // If the import were dropped, `new FitAddon()` would resolve to the window
    // shim object and throw a *different* TypeError — passing the test above
    // while breaking the same page.
    expect(code(ADMIN)).toMatch(/import\s*\{\s*FitAddon\s*\}\s*from\s*'xterm-addon-fit'/);
  });
});

describe('the window shim and its CDN consumers are left alone', () => {
  test('admin terminal still publishes the UMD-shaped global', () => {
    // dashboard/page.tsx and components/tabs/terminal-tab.tsx read
    // window.Terminal / window.FitAddon.FitAddon, and apps/web/AGENTS.md
    // documents that contract: "Don't remove the global re-publish unless you
    // also refactor the terminal modal." Fixing the modal must not delete it.
    expect(code(ADMIN)).toContain('(window as any).FitAddon = { FitAddon }');
    expect(code(ADMIN)).toContain('(window as any).Terminal = Terminal');
  });

  test('terminal-tab keeps the explicit-global spelling, which is correct there', () => {
    // It loads xterm from the CDN (lib.ts loadXterm), where the UMD sets
    // window.FitAddon = {FitAddon: class}. Reached via an explicit alias, so
    // nothing shadows it and `.FitAddon` is the constructor.
    expect(code(TAB)).toMatch(/\bW\.FitAddon\.FitAddon\s*\(/);
  });
});
