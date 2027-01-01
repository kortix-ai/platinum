// The CAPTCHA agent that does not start fails the create with a coded 500, never a 502: the edge in
// front of the API swaps a 502's body for its own HTML page, so the client got Cloudflare's "502: Bad
// gateway" and no code (Dev 2026-12-06: every mode "auto" create, 17/17, after 23 s).
import { describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const guest = { exit: 4, files: new Map<string, string>() };
const realInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...realInvm,
  writeFile: async (_sbx: string, path: string, data: Buffer) => { guest.files.set(path, data.toString()); },
  execInvm: async () => ({ ok: true, exit_code: guest.exit, stdout: '' }),
}));
const { CaptchaError, installCaptchaAgent, startPreinstalledCaptchaAgent } = await import('./captcha');
const { autoStart } = await import('./auto');
const { CAPTCHA_CONFIG } = await import('./image');

describe('the CAPTCHA agent at create', () => {
  test('not seen running: a coded 500 (browser_captcha_failed), never a 502 the edge would swallow', async () => {
    guest.exit = 4;
    for (const auto of [null, autoStart('US', false)]) {
      const e = await installCaptchaAgent('sbx_test', 'ptc_test', { solve: 'auto' } as never, auto).catch((x) => x);
      expect(e).toBeInstanceOf(CaptchaError);
      expect([e.status, e.code]).toEqual([500, 'browser_captcha_failed']);
    }
  });
  test('seen running: the create goes on', async () => {
    guest.exit = 0;
    await installCaptchaAgent('sbx_test', 'ptc_test', { solve: 'auto' } as never, autoStart('US', false));
  });
  test('the click rung reaches the agent only for an auto browser the create turned it on for (captcha.click)', async () => {
    guest.exit = 0;
    const config = async (settings: Record<string, unknown>) => {
      guest.files.clear();
      await installCaptchaAgent('sbx_test', 'ptc_test', settings as never, null);
      return JSON.parse(guest.files.get(`${CAPTCHA_CONFIG}.new`) ?? '{}');
    };
    expect((await config({ solve: 'auto', click: true })).click).toBe(true);
    expect((await config({ solve: 'auto' })).click).toBeUndefined();
    expect((await config({ solve: 'manual', click: true })).click).toBeUndefined();
  });
  test('the waits the agent gets by default: none for Turnstile, the click window as its wait for a browser that clicks', async () => {
    guest.exit = 0;
    const config = async (settings: Record<string, unknown>) => {
      guest.files.clear();
      await installCaptchaAgent('sbx_test', 'ptc_test', settings as never, null);
      return JSON.parse(guest.files.get(`${CAPTCHA_CONFIG}.new`) ?? '{}');
    };
    expect((await config({ solve: 'auto' })).wait).toMatchObject({ turnstile: 0, turnstile_click: 6000, recaptcha_v2: 0, cloudflare_challenge: 10000 });
    // Written out whole: an agent placed before turnstile_click (a warm pool's) reads only `turnstile`, and keeps the click.
    expect((await config({ solve: 'auto', click: true })).wait).toMatchObject({ turnstile: 6000, turnstile_click: 6000, recaptcha_v2: 0 });
  });
  test('the exit ladder reaches the agent only with recovery and the ladder (browserBlockLadder); without it the config is as before', async () => {
    guest.exit = 0;
    const config = async (opts: { recover?: boolean; ladder?: boolean }, auto: ReturnType<typeof autoStart> | null = null) => {
      guest.files.clear();
      await installCaptchaAgent('sbx_test', 'ptc_test', { solve: 'auto' } as never, auto, opts);
      return JSON.parse(guest.files.get(`${CAPTCHA_CONFIG}.new`) ?? '{}');
    };
    const on = await config({ recover: true, ladder: true });
    expect([on.recover, on.recover_switches, on.recover_budget_ms]).toEqual([true, 3, 8000]);
    const plain = await config({ recover: true });
    expect(plain.recover).toBe(true);
    expect('recover_switches' in plain || 'recover_budget_ms' in plain).toBe(false);
    // The ladder is recovery's: no recovery (or mode "auto"'s own egress ladder), no ladder.
    expect('recover_switches' in await config({ recover: false, ladder: true })).toBe(false);
    expect('recover_switches' in await config({ recover: true, ladder: true }, autoStart('US', false))).toBe(false);
  });
  test('Cloudflare\'s edge refusal reaches the agent only with recovery and its grant (browserBlockCloudflare); without it the config is as before', async () => {
    guest.exit = 0;
    const config = async (opts: { recover?: boolean; cf?: boolean }, auto: ReturnType<typeof autoStart> | null = null) => {
      guest.files.clear();
      await installCaptchaAgent('sbx_test', 'ptc_test', { solve: 'auto' } as never, auto, opts);
      return JSON.parse(guest.files.get(`${CAPTCHA_CONFIG}.new`) ?? '{}');
    };
    expect(await config({ recover: true, cf: true })).toMatchObject({ recover: true, recover_cf: true });
    expect('recover_cf' in await config({ recover: true })).toBe(false);
    // Recovery's: no recovery (or mode "auto"'s own egress ladder), no recover_cf.
    expect('recover_cf' in await config({ recover: false, cf: true })).toBe(false);
    expect('recover_cf' in await config({ recover: true, cf: true }, autoStart('US', false))).toBe(false);
  });
  test('PerimeterX\'s challenge reaches the agent only with recovery and its grant (browserBlockPerimeterX); without it the config is as before', async () => {
    guest.exit = 0;
    const config = async (opts: { recover?: boolean; px?: boolean; ladder?: boolean }, auto: ReturnType<typeof autoStart> | null = null) => {
      guest.files.clear();
      await installCaptchaAgent('sbx_test', 'ptc_test', { solve: 'auto' } as never, auto, opts);
      return JSON.parse(guest.files.get(`${CAPTCHA_CONFIG}.new`) ?? '{}');
    };
    const on = await config({ recover: true, px: true });
    expect(on).toMatchObject({ recover: true, recover_px: true });
    // One switch a site: the grant is not the ladder.
    expect('recover_switches' in on).toBe(false);
    expect('recover_px' in await config({ recover: true })).toBe(false);
    expect('recover_px' in await config({ recover: true, ladder: true })).toBe(false);
    // Recovery's: no recovery (or mode "auto"'s own egress ladder), no recover_px.
    expect('recover_px' in await config({ recover: false, px: true })).toBe(false);
    expect('recover_px' in await config({ recover: true, px: true }, autoStart('US', false))).toBe(false);
    // A warm pool's claim writes the same config to the agent that idles there.
    guest.files.clear();
    expect(await startPreinstalledCaptchaAgent('sbx_test', 'brw_test', 'ptc_test', { solve: 'auto' } as never, { recover: true, px: true })).toBe('started');
    expect(JSON.parse(guest.files.get(`${CAPTCHA_CONFIG}.new`) ?? '{}')).toMatchObject({ recover: true, recover_px: true });
    // Every place the create path puts the agent in (a cold create, a claim's idle agent, a claim's install) passes the grant.
    const service = readFileSync(join(import.meta.dir, 'service.ts'), 'utf8');
    const calls = [...service.matchAll(/(?:installCaptchaAgent|startPreinstalledCaptchaAgent)\([^;]*?\{ recover, ladder, cf(, px)?, platformAuto \}/g)];
    expect(calls).toHaveLength(3);
    expect(calls.every((m) => m[1] === ', px')).toBe(true);
  });
  test('the slide rung reaches the agent only for an auto browser the create turned it on for (captcha.slide)', async () => {
    guest.exit = 0;
    const config = async (settings: Record<string, unknown>) => {
      guest.files.clear();
      await installCaptchaAgent('sbx_test', 'ptc_test', settings as never, null);
      return JSON.parse(guest.files.get(`${CAPTCHA_CONFIG}.new`) ?? '{}');
    };
    expect((await config({ solve: 'auto', slide: true })).slide).toBe(true);
    expect((await config({ solve: 'auto' })).slide).toBeUndefined();
    expect((await config({ solve: 'manual', slide: true })).slide).toBeUndefined();
    // Independent of the click rung.
    expect(await config({ solve: 'auto', slide: true, click: true })).toMatchObject({ slide: true, click: true });
  });
  test('the carry reaches the agent only for an auto browser the create turned it on for (captcha.carry, off by default)', async () => {
    guest.exit = 0;
    const config = async (settings: Record<string, unknown>) => {
      guest.files.clear();
      await installCaptchaAgent('sbx_test', 'ptc_test', settings as never, null);
      return JSON.parse(guest.files.get(`${CAPTCHA_CONFIG}.new`) ?? '{}');
    };
    expect((await config({ solve: 'auto', carry: true })).carry).toBe(true);
    expect((await config({ solve: 'auto' })).carry).toBeUndefined();
    expect((await config({ solve: 'manual', carry: true })).carry).toBeUndefined();
  });
  test('the carry is off unless turned on: browsers.captcha_carry (default false), an org\'s captchaCarry over it', async () => {
    const { K, REGISTRY, __setConfigValueForTest, captchaCarryEnabled } = await import('../config');
    expect(REGISTRY[K.CAPTCHA_CARRY].default).toBe(false);
    try {
      __setConfigValueForTest(K.CAPTCHA_CARRY, undefined);
      __setConfigValueForTest(K.ORG_OVERRIDES, {});
      expect(captchaCarryEnabled('org_a')).toBe(false);
      __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { captchaCarry: true } });
      expect([captchaCarryEnabled('org_a'), captchaCarryEnabled('org_b')]).toEqual([true, false]);
      __setConfigValueForTest(K.CAPTCHA_CARRY, true);
      __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { captchaCarry: false } });
      expect([captchaCarryEnabled('org_a'), captchaCarryEnabled('org_b')]).toEqual([false, true]);
    } finally {
      __setConfigValueForTest(K.CAPTCHA_CARRY, undefined);
      __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
    }
  });
  test('the platform rung reaches the agent only for a browser created with it, with its identities and hosts (captcha.platform_auto)', async () => {
    guest.exit = 0;
    const pa = { platform: 'windows' as const, alt: { linux: { platform: 'linux' as const, userAgent: 'L' } }, hosts: { 'www.example.com': 'linux' as const } };
    const config = async (settings: Record<string, unknown>, platformAuto: unknown) => {
      guest.files.clear();
      await installCaptchaAgent('sbx_test', 'ptc_test', settings as never, null, { platformAuto: platformAuto as never });
      return JSON.parse(guest.files.get(`${CAPTCHA_CONFIG}.new`) ?? '{}');
    };
    expect((await config({ solve: 'auto', platform_auto: true }, pa)).platform_auto).toEqual(pa);
    expect((await config({ solve: 'manual', platform_auto: true }, pa)).platform_auto).toEqual(pa);
    // Created without it (no grant), or nothing drawn: none.
    expect((await config({ solve: 'auto' }, pa)).platform_auto).toBeUndefined();
    expect((await config({ solve: 'auto', platform_auto: true }, null)).platform_auto).toBeUndefined();
  });
});
