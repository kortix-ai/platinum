// The CAPTCHA agent that does not start fails the create with a coded 500, never a 502: the edge in
// front of the API swaps a 502's body for its own HTML page, so the client got Cloudflare's "502: Bad
// gateway" and no code (Dev 2026-12-06: every mode "auto" create, 17/17, after 23 s).
import { describe, expect, mock, test } from 'bun:test';

const guest = { exit: 4, files: new Map<string, string>() };
const realInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...realInvm,
  writeFile: async (_sbx: string, path: string, data: Buffer) => { guest.files.set(path, data.toString()); },
  execInvm: async () => ({ ok: true, exit_code: guest.exit, stdout: '' }),
}));
const { CaptchaError, installCaptchaAgent } = await import('./captcha');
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
