# @platinum-dev/captcha-turnstile

Pass Cloudflare Turnstile and the Cloudflare managed challenge, and solve slider and text puzzles,
on a Chromium page driven over CDP (playwright-core), with real OS-level input when an X display is
available.

```ts
import { chromium } from 'playwright-core';
import { pointerFor, solveTurnstile, detect, findGapByDiff, dragSlider, readCanvas } from '@platinum-dev/captcha-turnstile';

const browser = await chromium.connectOverCDP(cdpUrl);
const page = browser.contexts()[0].pages()[0];
await page.goto(url);

const pointer = await pointerFor(page, process.env.DISPLAY); // OS input (xdotool) on that display, else CDP input
if ((await detect(page)).challenge || (await detect(page)).turnstile) {
  const res = await solveTurnstile(page, { pointer });     // { ok, kind: 'turnstile'|'challenge', token?, clicks, ms }
}
```

## On a raw CDP connection

`@platinum-dev/captcha-turnstile/cdp` runs the same Turnstile solver and a detector without Playwright.
It runs no script in the page and asks for no cookies: it reads through the DOM and Target domains and
clicks with `Input.dispatchMouseEvent`. `CDP_METHODS` lists every method it sends, which a restricted
CDP connection must allow. The MCP server's `browser_captcha_detect` and `browser_captcha_solve` use it.

```ts
import { detectCdp, solveTurnstileCdp } from '@platinum-dev/captcha-turnstile/cdp';

const tab = { send: (method, params, sessionId) => conn.send(method, params, sessionId), targetId, sessionId };
await detectCdp(tab);                                // [{ kind, state, frame, box, text }]: turnstile, cloudflare_challenge,
                                                     // recaptcha_v2/v3, hcaptcha, geetest_v3/v4
await solveTurnstileCdp(tab, { timeoutMs: 45_000 }); // { ok, kind, token?, clicks, ms }, CDP input
```

## What is in it

| module | what |
|---|---|
| `core.ts` | the selectors, the widget's DOM snapshot reader and the solve loop (`solveTurnstileOn`) over a `TurnstileSurface`; no Playwright |
| `cdp.ts` | the surface and a detector on a raw CDP connection (DOM, Target and Input domains only) |
| `turnstile.ts` | finds the Turnstile iframe (any depth, through closed shadow roots, via the CDP frame tree), reads the checkbox box and the widget's visible state text with a shadow-piercing `DOM.getDocument` on the widget's own frame, clicks it, waits for the token or for the interstitial to be replaced by the site |
| `input.ts` | `OsInput`: XTEST events through one `xdotool` process per gesture into the browser's X display, mapped from viewport CSS px to screen px. `CdpInput`: the same gestures through `Input.dispatchMouseEvent` |
| `human.ts` | seeded pointer paths: Bezier with a bow, ease-in-out speed, Fitts's-law duration, tremor, overshoot and correction; slider drags with fast start, slow approach, overshoot pull-back and a dwell before release |
| `slider.ts` | gap finding three ways (two-render diff, piece outline template match by NCC on Sobel edges, background-only vertical-edge pair) and `dragSlider` |
| `image.ts`, `capture.ts` | dependency-free PNG decoder, grayscale, Sobel; reading a canvas (`toDataURL`) or an element screenshot into pixels |
| `text.ts` | `TextOcr`: ddddocr (MIT) in a long-lived `python -I` worker; set `PT_DDDDOCR_PYTHON` to a venv with `ddddocr` |

## Requirements for OS input

The browser must be **headful** on an X display (Xvfb is enough, no window manager needed) and `xdotool`
must be on PATH where the library runs, which therefore has to be the machine that owns that display
(inside the browser's VM for a Platinum browser). Without a display, use `CdpInput`.

## Tests

```
bun test                                            # unit: paths, PNG decoder, gap finders (synthetic puzzles)
PT_CAPTCHA_E2E=1 node --test test/e2e.node.ts       # real Chromium vs Cloudflare's interactive test sitekey
```

`bench/` holds the measurement scripts (run with node; they start their own Xvfb and Chromium with
the flags from `apps/api/src/browsers/image.ts`): `turnstile.ts`, `recaptcha.ts`, `geetest3.ts`,
`ocr/eval_text.py`.
