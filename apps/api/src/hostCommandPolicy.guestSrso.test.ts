// A command that brings a VM up carries `guestSrso: 'microcode'` when, and only when, its owner asks for the
// guest kernel's microcode-only SRSO mitigation (limits.org_overrides[org].guestSrsoMicrocode, else
// flags.guest_srso_microcode) and the VM is not a browser's: never a browser sandbox (metadata.browser_id),
// never the capture of a browser template (seedBaker.ts guestSrsoOwnerFor), never a builder whose owner the
// baker did not name. Every other payload is what it was.
import { test, expect, mock, afterEach } from 'bun:test';

mock.module('./db/client', () => ({ db: {}, sql: {}, url: '' }));
const { enqueueHostCommand } = await import('./hostCommandPolicy');
const { __setConfigValueForTest, guestSrsoMicrocodeEnabled } = await import('./config');
const { guestSrsoOwnerFor, captureLineage, SRSO_BROWSER_PREFIXES } = await import('./seedBaker');
const { LIVE_TEMPLATE_PREFIX } = await import('./browsers/liveTemplate');
const { readFileSync } = await import('node:fs');
const { ALL_BROWSER_TEMPLATE_PREFIXES } = await import('./browsers/image');

function fakeTx() {
  const inserted: any[] = [];
  const tx: any = {
    execute: async () => [],
    insert: () => ({ values: async (v: any) => { inserted.push(v); } }),
  };
  return { tx, inserted };
}

const known = (metadata: Record<string, unknown> = {}) => ({ metadata, hasLiveSecrets: false, hasVolMounts: false, secretPolicyV: 3 });
const cmd = (op: string, payload: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  ({ hostId: 'host_a', sandboxId: 'sbx_1', op, visibilityTimeoutS: 180, payload: { sandboxId: 'sbx_1', ...payload }, replayKnown: known(), ...extra }) as any;
const sent = async (c: any) => {
  const { tx, inserted } = fakeTx();
  await enqueueHostCommand(c, tx);
  return inserted[0].payload;
};

afterEach(() => {
  __setConfigValueForTest('limits.org_overrides', {});
  __setConfigValueForTest('flags.guest_srso_microcode', false);
});

test('the resolver: an org override wins either way, else the global flag, default off', () => {
  expect(guestSrsoMicrocodeEnabled('org_a')).toBe(false);
  expect(guestSrsoMicrocodeEnabled(null)).toBe(false);
  __setConfigValueForTest('limits.org_overrides', { org_on: { guestSrsoMicrocode: true }, org_off: { guestSrsoMicrocode: false } });
  expect(guestSrsoMicrocodeEnabled('org_on')).toBe(true);
  expect(guestSrsoMicrocodeEnabled('org_off')).toBe(false);
  expect(guestSrsoMicrocodeEnabled(null)).toBe(false);
  __setConfigValueForTest('flags.guest_srso_microcode', true);
  expect(guestSrsoMicrocodeEnabled('org_a')).toBe(true);
  expect(guestSrsoMicrocodeEnabled(null)).toBe(true);
  expect(guestSrsoMicrocodeEnabled('org_off')).toBe(false);
  // The admin PATCH refuses anything but a boolean (validateOrgOverrides via ORG_BOOL_FIELDS).
  expect(() => __setConfigValueForTest('limits.org_overrides', { org_junk: { guestSrsoMicrocode: 'yes' } })).toThrow(/must be a boolean/);
});

test('a plain sandbox of an org with the override: every boot op carries it, no other op does', async () => {
  __setConfigValueForTest('limits.org_overrides', { org_on: { guestSrsoMicrocode: true } });
  for (const op of ['sandbox.create', 'sandbox.start', 'sandbox.restore_clone', 'sandbox.resize_boot']) {
    expect((await sent(cmd(op, { orgId: 'org_on' }))).guestSrso).toBe('microcode');
  }
  expect((await sent(cmd('sandbox.stop', { orgId: 'org_on' }))).guestSrso).toBeUndefined();
  expect((await sent(cmd('sandbox.create', { orgId: 'org_plain' }))).guestSrso).toBeUndefined();
});

test('off by default: the payload is exactly what it was, and a stale guestSrso is dropped', async () => {
  const p = await sent(cmd('sandbox.create', { orgId: 'org_plain', cpu: 2 }));
  expect(p).toEqual({ sandboxId: 'sbx_1', orgId: 'org_plain', cpu: 2 });
  expect('guestSrso' in (await sent(cmd('sandbox.create', { orgId: 'org_plain', guestSrso: 'microcode' })))).toBe(false);
});

test('never a browser: a browser sandbox keeps Safe RET whatever its org or the flag says', async () => {
  __setConfigValueForTest('limits.org_overrides', { org_on: { guestSrsoMicrocode: true } });
  __setConfigValueForTest('flags.guest_srso_microcode', true);
  for (const op of ['sandbox.create', 'sandbox.restore_clone', 'sandbox.start']) {
    const p = await sent({ ...cmd(op, { orgId: 'org_on', guestSrso: 'microcode' }), replayKnown: known({ browser_id: 'brw_01ABC', pool: true }) });
    expect(p.guestSrso).toBeUndefined();
  }
});

test('a template capture follows its owner, and a browser template never gets it', async () => {
  __setConfigValueForTest('limits.org_overrides', { org_on: { guestSrsoMicrocode: true } });
  const builder = (owner?: { orgId: string | null; browser: boolean; ask?: boolean }) =>
    ({ ...cmd('sandbox.create', { cpu: 8 }), replayKnown: { ...known({ pool: true, snapshotBuilder: true, snapshotName: 'stateful-tpl_x' }), orgId: 'org_pool_warm_internal' }, ...(owner ? { guestSrsoOwner: owner } : {}) });
  // An org template captured with the org's override carries it.
  expect((await sent(builder(guestSrsoOwnerFor(['my-node22'], 'org_on')))).guestSrso).toBe('microcode');
  // A platform template only while the global flag is on.
  expect((await sent(builder(guestSrsoOwnerFor(['pt-base'], null)))).guestSrso).toBeUndefined();
  __setConfigValueForTest('flags.guest_srso_microcode', true);
  expect((await sent(builder(guestSrsoOwnerFor(['pt-base'], null)))).guestSrso).toBe('microcode');
  // Browser templates, headless or headful, any size, platform or named like one by an org: never.
  expect(ALL_BROWSER_TEMPLATE_PREFIXES.length).toBeGreaterThan(3);
  for (const prefix of ALL_BROWSER_TEMPLATE_PREFIXES) {
    const owner = guestSrsoOwnerFor([`${prefix}3d8e0ae1-45a3b009`], null);
    expect(owner.browser).toBe(true);
    expect((await sent(builder(owner))).guestSrso).toBeUndefined();
  }
  expect(guestSrsoOwnerFor(['browser-3d8e0ae1-45a3b009'], null).browser).toBe(true);
  expect((await sent(builder(guestSrsoOwnerFor(['browser-mine'], 'org_on')))).guestSrso).toBeUndefined();
  // The baker's own answer wins over a flag that flipped after it read the lineage: asked no, nothing.
  expect((await sent(builder({ orgId: null, browser: false, ask: false }))).guestSrso).toBeUndefined();
  expect((await sent(builder({ orgId: null, browser: true, ask: true }))).guestSrso).toBeUndefined();
  // A builder whose owner the baker did not name gets nothing, flag or not.
  expect((await sent(builder())).guestSrso).toBeUndefined();
});

test('a command whose sandbox row was not read, or whose org is unknown, sends nothing', async () => {
  __setConfigValueForTest('flags.guest_srso_microcode', true);
  const { tx, inserted } = fakeTx();
  await enqueueHostCommand({ ...cmd('sandbox.create', {}), replayKnown: undefined }, tx);
  expect(inserted[0].payload.guestSrso).toBeUndefined();
  expect((await sent(cmd('sandbox.create', {}))).guestSrso).toBeUndefined();
});

test('live browser templates and every template derived from a browser one are browsers', async () => {
  expect(SRSO_BROWSER_PREFIXES).toContain(LIVE_TEMPLATE_PREFIX);
  expect(guestSrsoOwnerFor(['live-browser-us-en-managed-r3-202612112200'], null).browser).toBe(true);
  // A derived template's lineage (build_spec.derived_from), nearest first.
  const rows: Record<string, { name: string; buildSpec?: unknown }> = {
    tpl_head: { name: 'browser-3d8e0ae1-45a3b009' },
    tpl_mid: { name: 'my-derived', buildSpec: { derived_from: 'tpl_head' } },
  };
  const read = async (id: string) => rows[id];
  const lineage = await captureLineage({ buildSpec: { derived_from: 'tpl_mid' } }, read);
  expect(lineage).toEqual(['my-derived', 'browser-3d8e0ae1-45a3b009']);
  expect(guestSrsoOwnerFor(['org-snapshot-of-a-browser', ...lineage], 'org_on').browser).toBe(true);
  expect(await captureLineage({ buildSpec: null }, read)).toEqual([]);
  // A lineage that cannot be read counts as a browser's: never the microcode mode on a guess.
  const failed = await captureLineage({ buildSpec: { derived_from: 'tpl_x' } }, async () => { throw new Error('reset'); });
  expect(guestSrsoOwnerFor(['plain', ...failed], 'org_on').browser).toBe(true);
  // A parent that is gone counts the same.
  const gone = await captureLineage({ buildSpec: { derived_from: 'tpl_gone' } }, async () => undefined);
  expect(guestSrsoOwnerFor(['plain', ...gone], 'org_on').browser).toBe(true);
  // A plain derived lineage stays plain.
  const plain = await captureLineage({ buildSpec: { derived_from: 'tpl_p' } }, async () => ({ name: 'node22' }));
  expect(guestSrsoOwnerFor(['plain', ...plain], 'org_on').browser).toBe(false);
});

test('the baker hands its capture owner, lineage included, to the builder create', () => {
  const src = readFileSync(new URL('./seedBaker.ts', import.meta.url), 'utf8');
  const body = src.slice(src.indexOf('async function buildSnapshotTemplate('), src.indexOf('async function maintainOnce('));
  expect(body).toContain('guestSrsoOwner: { ...guestSrsoOwnerFor([tpl.name, cfg.template, ...lineage], tpl.orgId), ask: srsoAsk },');
  expect(body.indexOf('const lineage = ')).toBeGreaterThan(0);
  expect(body.indexOf('const lineage = ')).toBeLessThan(body.indexOf('guestSrsoOwner:'));
});
