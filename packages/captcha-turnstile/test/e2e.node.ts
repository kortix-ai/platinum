// Drives a real Chromium against Cloudflare's always-interactive test sitekey on a local page.
// Needs Chromium (CHROME or the playwright cache), network access to challenges.cloudflare.com, and
// Xvfb + xdotool for the OS-input case. Opt in with PT_CAPTCHA_E2E=1.
//
// Run it with node, not bun: bun's WebSocket hangs on playwright's connectOverCDP.
//   PT_CAPTCHA_E2E=1 node --test test/e2e.node.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launch } from '../bench/env.ts';
import { serve } from '../bench/testpage.ts';
import { CdpInput, OsInput, detect, findTurnstile, readWidget, solveTurnstile } from '../src/index.ts';

const on = process.env.PT_CAPTCHA_E2E === '1';

for (const [mode, input] of [['headful', 'os'], ['headless', 'cdp']] as const) {
  test(`interactive test sitekey: ${mode} + ${input} click yields a token`, { skip: !on, timeout: 90_000 }, async () => {
    const { server, base } = await serve();
    const L = await launch(mode);
    try {
      const page = L.browser.contexts()[0].pages()[0];
      await page.goto(`${base}/?k=interactive`);
      const pointer = input === 'os' ? await OsInput.forPage(page, L.display!) : new CdpInput(page);
      if (pointer instanceof OsInput) await pointer.warp();
      // the widget is there and found through the closed shadow root
      for (let i = 0; i < 20 && !(await findTurnstile(page)).length; i++) await new Promise((r) => setTimeout(r, 500));
      const [w] = await findTurnstile(page);
      assert.ok(w, 'widget iframe found');
      const dom = await readWidget(page, w);
      assert.ok(dom.checkbox, 'checkbox located through the shadow-piercing snapshot');
      assert.equal((await detect(page)).turnstile, true);
      const res = await solveTurnstile(page, { pointer, timeoutMs: 30_000 });
      assert.equal(res.ok, true);
      assert.equal(res.clicks, 1);
      assert.equal(res.token, 'XXXX.DUMMY.TOKEN.XXXX'); // the test sitekeys' fixed token
    } finally { await L.close(); server.close(); }
  });
}
