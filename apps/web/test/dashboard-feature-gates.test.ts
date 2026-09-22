// EVERY flag-gated surface in the dashboard, claimed in one place.
//
// The Workers tab shipped UNGATED while flags.cell_runtime_enabled was off in
// production: the sidebar advertised it and every create behind it answered
// 501 runtime_not_enabled. Nothing caught that, because nothing asserted which
// entries are conditional and which are not.
//
// page.tsx is @ts-nocheck (next.config.ts says so — "strict types come in the
// redesign pass") and builds its navigation inside a component too large to
// mount here, so these read the SOURCE, the same way workers-tab.test.ts reads
// WorkersTab.tsx. A source fence is weaker than executing it, and still strong
// enough to have caught the bug that prompted it.
import { test, describe, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const page = readFileSync(resolve(import.meta.dirname, '../app/dashboard/page.tsx'), 'utf8');

/** The `groups` literal that builds the sidebar. */
const groups = (() => {
  const start = page.indexOf('const groups = [');
  expect(start).toBeGreaterThan(-1);
  const end = page.indexOf("\n  ];", start);
  expect(end).toBeGreaterThan(start);
  return page.slice(start, end);
})();

/** Each tab body lives in an `else if (tab === 'x')` arm. */
function bodyArm(tab: string): string {
  const start = page.indexOf(`else if (tab === '${tab}')`);
  expect(start).toBeGreaterThan(-1);
  const next = page.indexOf("\n  else if (tab === '", start + 10);
  return page.slice(start, next > start ? next : start + 2000);
}

describe('a flag-gated tab is conditional in the sidebar', () => {
  // tab id → the me.features field that governs it
  const gated: Array<[string, string]> = [
    ['workers', 'cellRuntimeEnabled'],
    ['volumes', 'volumesEnabled'],
    ['apps', 'appsEnabled'],
  ];

  for (const [tab, feature] of gated) {
    test(`${tab} renders only when me.features.${feature} is on`, () => {
      // The entry must be inside a spread guarded by its own feature, not a
      // bare element. `...(me?.features?.X ? [ … ] : [])` is the shape every
      // gated entry uses; a bare `['workers', …]` is the bug this catches.
      const re = new RegExp(
        `\\.\\.\\.\\(me\\?\\.features\\?\\.${feature}\\s*\\?[\\s\\S]{0,200}?'${tab}'`,
      );
      expect(groups).toMatch(re);
    });

    test(`a deep-link to #${tab} with the flag off bounces instead of rendering`, () => {
      const arm = bodyArm(tab);
      expect(arm).toContain(`me.features?.${feature}`);
      expect(arm).toContain("window.location.hash = 'sandboxes'");
    });

    test(`#${tab} does not bounce while \`me\` is still null`, () => {
      // The flag reads false before the probe resolves. Without this guard a
      // refresh on the tab lands on Sandboxes, which is a bug the volumes and
      // apps arms already carry a comment about.
      const arm = bodyArm(tab);
      const meGuard = arm.indexOf('if (!me)');
      const flagGuard = arm.indexOf(`me.features?.${feature}`);
      expect(meGuard).toBeGreaterThan(-1);
      expect(meGuard).toBeLessThan(flagGuard);
    });
  }
});

describe('an ungated tab stays unconditional', () => {
  // These have no feature switch the page can see, and gating them would hide
  // a surface that works. Secrets in particular is deliberate: the switch is
  // the control plane's keyring, which this page cannot observe.
  for (const tab of ['sandboxes', 'templates', 'apikeys', 'secrets', 'webhooks']) {
    test(`${tab} is not wrapped in a feature spread`, () => {
      const idx = groups.indexOf(`'${tab}'`);
      expect(idx).toBeGreaterThan(-1);
      const before = groups.slice(Math.max(0, idx - 160), idx);
      expect(before).not.toMatch(/\.\.\.\(me\?\.features\?\.\w+\s*\?[^)]*$/);
    });
  }
});

describe('the gate and the refusal read the same flag', () => {
  test('cellRuntimeEnabled is served from me.features', () => {
    const auth = readFileSync(resolve(import.meta.dirname, '../../api/src/api/auth.ts'), 'utf8');
    // Not a re-derivation: the create path refuses on cfgBool(K.CELL_RUNTIME)
    // (api/sandboxes.ts). Reading the one flag through the one helper is what
    // stops the tab and the 501 from drifting apart.
    expect(auth).toContain('cellRuntimeEnabled: cfgBool(K.CELL_RUNTIME)');
  });
});
