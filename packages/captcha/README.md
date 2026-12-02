# platinum_captcha

Finds and solves a CAPTCHA on a page you already drive over CDP (Playwright
`connect_over_cdp` to a Platinum browser, or any Chromium). Models run on the client, on CPU.
No CAPTCHA service is called.

```python
from playwright.async_api import async_playwright
from platinum_captcha import detect, solve_page
from platinum_captcha.models import load_stt, load_scorer

stt = load_stt("base.en")                              # faster-whisper, int8
scorer = load_scorer(clip_dir="/models/clip-l14")      # CLIP ViT-L/14 int8 ONNX
async with async_playwright() as pw:
    page = (await pw.chromium.connect_over_cdp(cdp_url)).contexts[0].pages[0]
    if await detect(page):                             # 'recaptcha-v2' | 'hcaptcha' | None
        out = await solve_page(page, stt=stt, scorer=scorer, prefer="audio")
        print(out.solved, out.how, out.seconds, out.notes)
```

| Kind | What it does |
| --- | --- |
| reCAPTCHA v2 checkbox | Clicks the box with curved mouse movement. Returns `how="checkbox"` if no challenge opens. |
| reCAPTCHA v2 audio | Fetches the clip inside the challenge frame and transcribes it locally. Reloads after a wrong answer. Stops on Google's "automated queries" block (`how="rate-limited"`). |
| reCAPTCHA v2 image | Scores each tile with zero-shot CLIP: target vs. scene prompts, and target vs. the other target classes. Follows dynamic 3x3 replacements and adds the next tile on "select more". |
| hCaptcha | Clicks the box. Answers single-object prompts ("choose the X") by a CLIP window search over the canvas. Refreshes past reasoning puzzles (drag, break the pattern, same as the example). |

Models (not bundled; give a path):
- Whisper: faster-whisper `base.en` or `small.en` (MIT); fetched by faster-whisper on first use.
- CLIP: `Xenova/clip-vit-large-patch14` or `-base-patch16`, files `onnx/vision_model_quantized.onnx`,
  `onnx/text_model_quantized.onnx`, `tokenizer.json` (MIT weights), in one directory.
- Optional: a YOLO classification ONNX with `names` metadata (`YoloClsScorer`), configured by path.

Dependencies: `playwright faster-whisper onnxruntime tokenizers pillow numpy` (and `av`, which
faster-whisper pulls in). `PT_CAPTCHA_THREADS` sets the ONNX/CTranslate2 thread count (default 4).
`PT_CAPTCHA_DUMP=<dir>` keeps every grid's tiles and scores and every audio clip, for tuning.

## Bench

```
python bench/run.py --mode ours|hardened|platinum --site recaptcha|hcaptcha|hcaptcha-test \
    --prefer audio|image [--stt base.en|small.en|none] [--clip DIR] --n 5 --out results.jsonl
```
`ours` starts Chromium with the flags parsed from `apps/api/src/browsers/image.ts`. `hardened`
runs the same binary headful under Xvfb, without the swiftshader, headless and pointer overrides.
`platinum` creates a real browser with `PLATINUM_API_KEY` and always deletes it afterwards. Each
line records the outcome, wall time, solver CPU seconds and peak RSS, and the browser's CPU and RSS
(local modes only).

Tests: `python -m pytest tests` (offline, no models).
