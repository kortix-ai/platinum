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

## What is in it

| module | what |
|---|---|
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
