// The CAPTCHA agent that does not start fails the create with a coded 500, never a 502: the edge in
// front of the API swaps a 502's body for its own HTML page, so the client got Cloudflare's "502: Bad
// gateway" and no code (Dev 2026-12-06: every mode "auto" create, 17/17, after 23 s).
import { describe, expect, mock, test } from 'bun:test';

const guest = { exit: 4 };
const realInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...realInvm,
  writeFile: async () => {},
  execInvm: async () => ({ ok: true, exit_code: guest.exit, stdout: '' }),
}));
const { CaptchaError, installCaptchaAgent } = await import('./captcha');
const { autoStart } = await import('./auto');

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
});
