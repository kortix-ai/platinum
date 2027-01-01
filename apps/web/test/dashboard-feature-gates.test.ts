// EVERY flag-gated surface in the dashboard, claimed in one place.
//
// The Workers tab shipped UNGATED while flags.cell_runtime_enabled was off in
// production: the sidebar advertised it and every create behind it answered
// 501 runtime_not_enabled. Nothing caught that, because nothing asserted which
// entries are conditional and which are not.
//
// page.tsx is @ts-nocheck (next.config.ts: "strict types come in the redesign
// pass") and builds its navigation inside a component too large to mount here,
// so these read the SOURCE, the same way workers-tab.test.ts reads
// WorkersTab.tsx. A source fence is weaker than executing it, and still strong
// enough to have caught the bug that prompted it.
//
// node:test like the other web tests — the web tsconfig has no bun types, and
// `bun:test` fails the CI typecheck (workers-tab.test.ts says so too).
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const here = import.meta.dirname;
const page = readFileSync(resolve(here, '../app/dashboard/page.tsx'), 'utf8');

/** The `groups` literal that builds the sidebar. */
const groups = (() => {
  const start = page.indexOf('const groups = [');
  assert.ok(start > -1, 'the groups literal must exist in page.tsx');
  const end = page.indexOf('\n  ];', start);
  assert.ok(end > start, 'the groups literal must terminate');
  return page.slice(start, end);
})();

/** Each tab body lives in an `else if (tab === 'x')` arm. */
function bodyArm(tab: string): string {
  const start = page.indexOf(`else if (tab === '${tab}')`);
  assert.ok(start > -1, `page.tsx must have a body arm for '${tab}'`);
  const next = page.indexOf("\n  else if (tab === '", start + 10);
  return page.slice(start, next > start ? next : start + 2000);
}

// tab id → the me.features field that governs it
const GATED: Array<[string, string]> = [
  ['workers', 'cellRuntimeEnabled'],
  ['apps', 'appsEnabled'],
  ['runners', 'runnersEnabled'],
  ['agents', 'agentProfilesEnabled'],
];

describe('a flag-gated tab is conditional in the sidebar', () => {
  for (const [tab, feature] of GATED) {
    test(`${tab} renders only when me.features.${feature} is on`, () => {
      // The entry must sit inside a spread guarded by its own feature. A bare
      // `['workers', …]` is precisely the bug this catches.
      const re = new RegExp(
        `\\.\\.\\.\\(me\\?\\.features\\?\\.${feature}\\s*\\?[\\s\\S]{0,200}?'${tab}'`,
      );
      assert.match(groups, re, `'${tab}' must be gated on me.features.${feature}`);
    });

    test(`a deep-link to #${tab} with the flag off bounces instead of rendering`, () => {
      const arm = bodyArm(tab);
      assert.ok(arm.includes(`me.features?.${feature}`), `#${tab} body must consult ${feature}`);
      assert.ok(arm.includes("window.location.hash = 'sandboxes'"), `#${tab} must bounce when off`);
    });

    test(`#${tab} does not bounce while \`me\` is still null`, () => {
      // The flag reads false before the probe resolves. Without this guard a
      // refresh on the tab lands on Sandboxes — a bug the apps arm
      // already carry a comment about.
      const arm = bodyArm(tab);
      const meGuard = arm.indexOf('if (!me)');
      const flagGuard = arm.indexOf(`me.features?.${feature}`);
      assert.ok(meGuard > -1, `#${tab} needs the !me pre-probe guard`);
      assert.ok(meGuard < flagGuard, `the !me guard must precede the ${feature} check`);
    });
  }
});

test('the Apps pages are mounted for one organization at a time (OfOrg, apps-pages.test.tsx)', () => {
  assert.match(bodyArm('apps'), /h\(OfOrg, \{ org: me\.activeOrgId \}, body\)/);
});

describe('an ungated tab stays unconditional', () => {
  // No feature switch the page can see, and gating them would hide a surface
  // that works. Secrets especially: its switch is the control plane's keyring,
  // which this page cannot observe.
  for (const tab of ['sandboxes', 'templates', 'apikeys', 'secrets', 'webhooks']) {
    test(`${tab} is not wrapped in a feature spread`, () => {
      const idx = groups.indexOf(`'${tab}'`);
      assert.ok(idx > -1, `'${tab}' must be in the sidebar`);
      const before = groups.slice(Math.max(0, idx - 160), idx);
      assert.doesNotMatch(before, /\.\.\.\(me\?\.features\?\.\w+\s*\?[^)]*$/,
        `'${tab}' must not be feature-gated`);
    });
  }
});

describe('the gate and the refusal read the same flag', () => {
  test('cellRuntimeEnabled is served from the per-org predicate', () => {
    const auth = readFileSync(resolve(here, '../../api/src/api/auth.ts'), 'utf8');
    // Not a re-derivation: the create path refuses on cellRuntimeEnabled
    // (api/sandboxes.ts). One predicate is what stops the tab and the 501 from
    // drifting apart.
    assert.ok(auth.includes('cellRuntimeEnabled: cellRuntimeEnabled(auth.orgId)'),
      'auth.ts must serve cellRuntimeEnabled from the same predicate the refusal reads');
  });
  test('runnersEnabled is the switch every runner route 404s behind, and the App check they answer 503 behind', () => {
    const auth = readFileSync(resolve(here, '../../api/src/api/auth.ts'), 'utf8');
    const routes = readFileSync(resolve(here, '../../api/src/api/runners.ts'), 'utf8');
    assert.ok(auth.includes('runnersEnabled: runnersOn() && runnerAppConfigured()'),
      'auth.ts must serve runnersEnabled from runners.enabled and runnerAppConfigured');
    assert.ok(routes.includes("runnersOn() ? next() : c.json({ error: 'no such route', code: 'not_found' }, 404)"),
      'the runner routes must 404 on runners.enabled off');
    assert.ok(routes.includes('if (!runnerAppConfigured())'), 'the runner routes must refuse on runnerAppConfigured');
  });
});
