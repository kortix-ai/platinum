// A pooled browser is made under its org's settings as they were at the fill (warmPool.ts). Its pool
// key hashes every org setting the create path reads that makes the browser what it is, so a create
// under other settings never claims it. This guard holds the two lists together: an org setting the
// create path starts reading must either join poolClass's hash or be named here with why it does not
// change a pooled browser. Without it, a new per-org switch would reach cold creates and silently
// not pooled ones.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const src = (f: string) => readFileSync(join(import.meta.dir, f), 'utf8');

/** Org reads of the create path that do not change what a pooled browser is, and why. */
const NOT_IN_KEY: Record<string, string> = {
  wantsFloorFill: 'picks the HOST a fill is placed on (browsers.prefer_hosts, preferHosts.ts), never what the browser is: the same pooled browser on either host serves the same creates',
  browserWarmPoolEnabled: 'the grant itself: whether a create may claim at all',
  browserFastClaimEnabled: 'how a claim is made (one round trip, flags.browser_fast_claim), never what the claimed browser is: the same pooled browser is taken and handed out the same way',
  poolAdmits: 'admission (credit, region, residential, room), as the sandbox create\'s: whether a create may claim, not what the browser is',
  browserAnswerAtRestoreOn: 'when the create answers, not what the browser is; a fill never answers early',
  liveTemplateFor: 'a fill never takes a live image',
  startExitRace: 'how the exit is found; a pooled browser\'s exit is checked at the fill either way',
  profileExitState: 'profiles only, which are never pooled',
  recordProfileExitSession: 'profiles only, which are never pooled',
  recordProfileExitUnverified: 'profiles only, which are never pooled',
  checkCaptchaCreate: 'CAPTCHA settings only, which are never pooled',
  blockRecoveryEnabled: 'read where the CAPTCHA agent goes in, which for a pooled browser is at its claim (claimFromPool reads it again there): nothing of it is in a pooled browser before then',
  blockRecoveryLadderEnabled: 'read with blockRecoveryEnabled where the CAPTCHA agent goes in, which for a pooled browser is at its claim (its config is written there): nothing of it is in a pooled browser before then',
  blockRecoveryCloudflareEnabled: 'read with blockRecoveryEnabled where the CAPTCHA agent goes in, which for a pooled browser is at its claim (its config is written there): nothing of it is in a pooled browser before then',
  blockRecoveryPerimeterXEnabled: 'read with blockRecoveryEnabled where the CAPTCHA agent goes in, which for a pooled browser is at its claim (its config is written there): nothing of it is in a pooled browser before then',
  captchaClickEnabled: 'CAPTCHA settings only (the click rung), which are never pooled',
  captchaSlideEnabled: 'CAPTCHA settings only (the slide rung), which are never pooled',
  captchaCarryEnabled: 'CAPTCHA settings only (the agent\'s carry), which are never pooled',
  browserPlatformAutoEnabled: 'CAPTCHA settings only (the platform rung), which are never pooled: its config goes in at the claim (claimPlatformAuto)',
  platformAutoConfig: 'the platform rung\'s agent config (identities drawn from the machine, the org\'s remembered hosts), written where the CAPTCHA agent goes in: at a claim for a pooled browser (claimPlatformAuto)',
  takeLease: 'a held profile only, which is never pooled',
  notePlace: 'notes the place a create of the org named, for its pool\'s keys and fills (the place is in the key itself, poolClass)',
  noteViewport: 'notes the viewport a create of the org asked for, for its pool\'s fills to draw their screens for (claims check each browser\'s screen); changes no browser',
  sealedExtensionRefusal: 'extensions and sealed profiles only, which are never pooled',
  browserUnlockedFor: 'a pool fill is never unlocked (browsers/unlocked.ts refuses input.pool), so no pooled browser carries it',
};

describe('the warm pool key covers every org setting a create reads', () => {
  const service = src('service.ts');
  const start = service.indexOf('export async function createBrowser(');
  const end = service.indexOf('// ── warm pool (warmPool.ts)');
  const createPath = service.slice(start, end);
  const pool = src('warmPool.ts');
  const key = pool.slice(pool.indexOf('export function poolClass('), pool.indexOf('export const bucketOfKey'));

  test('the slices are found (the guard reads real code)', () => {
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    expect(key).toContain('createHash');
  });

  test('each per-org read of the create path is in the key or named as not changing a pooled browser', () => {
    const orgReads = new Set([...createPath.matchAll(/\b([A-Za-z]\w*)\(auth\.orgId\b/g)].map((m) => m[1]!));
    // The global defaults the fingerprint and switches read too.
    for (const m of createPath.matchAll(/\b(browser[A-Z]\w*)\(\)/g)) orgReads.add(m[1]!);
    expect(orgReads.size).toBeGreaterThan(5);
    const missing = [...orgReads].filter((f) => !NOT_IN_KEY[f] && !new RegExp(`\\b${f}\\(`).test(key));
    expect(missing, `org settings the create path reads that the warm pool key does not hash: ${missing.join(', ')}. `
      + 'Add each to poolClass (warmPool.ts) or, if it cannot change a pooled browser, to NOT_IN_KEY here with why.').toEqual([]);
  });

  // Read by the sandbox create route, not by createBrowser, so the scan above never sees it: a fill restores the
  // browser template's burst capture under the org's grant (api/sandboxes.ts burstVcpusForTemplate).
  test('the key hashes the org\'s browser burst vCPUs, which the sandbox route reads for a fill', () => {
    expect(key).toMatch(/\bbrowserBurstVcpusFor\(orgId\)/);
    expect(src('../seedBaker.ts')).toMatch(/isPlatformBrowserTemplate\(tpl\) \? browserBurstVcpusFor\(orgId\)/);
  });

  test('NOT_IN_KEY names only reads that still exist', () => {
    for (const f of Object.keys(NOT_IN_KEY)) expect([f, createPath.includes(`${f}(`)]).toEqual([f, true]);
  });
});
