// Text CAPTCHAs (distorted characters in an image) through ddddocr (MIT, ONNX on CPU), run as a
// Python child process. The library itself stays dependency-free: point `python` at an interpreter
// that has `ddddocr` installed (e.g. a venv), or set PT_DDDDOCR_PYTHON.
import { spawn } from 'node:child_process';
import type { Locator } from 'playwright-core';

// Isolated mode (-I): no user site-packages, no script dir or cwd on sys.path.
const SCRIPT = `
import sys, base64, json
import ddddocr
o = ddddocr.DdddOcr(show_ad=False, beta=BETA)
for line in sys.stdin:
    line = line.strip()
    if not line: continue
    req = json.loads(line)
    img = base64.b64decode(req["png"])
    if req.get("charset"): o.set_ranges(req["charset"])
    out = o.classification(img)
    sys.stdout.write(json.dumps({"text": out}) + "\\n"); sys.stdout.flush()
`;

export interface OcrOptions {
  python?: string;
  /** ddddocr's second model; better on some fonts. */
  beta?: boolean;
  timeoutMs?: number;
}

/** A long-lived OCR worker: the model loads once (about a second), then each image takes tens of ms. */
export class TextOcr {
  private proc;
  private buf = '';
  private waiters: Array<{ resolve: (s: string) => void; reject: (e: Error) => void }> = [];
  private timeoutMs: number;

  constructor(opts: OcrOptions = {}) {
    const py = opts.python ?? process.env.PT_DDDDOCR_PYTHON ?? 'python3';
    this.timeoutMs = opts.timeoutMs ?? 20_000;
    this.proc = spawn(py, ['-I', '-c', SCRIPT.replace('BETA', opts.beta ? 'True' : 'False')], { stdio: ['pipe', 'pipe', 'pipe'] });
    let err = '';
    this.proc.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    this.proc.stdout.on('data', (d) => {
      this.buf += d;
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1);
        const w = this.waiters.shift();
        try { w?.resolve((JSON.parse(line) as { text: string }).text); } catch (e) { w?.reject(e as Error); }
      }
    });
    this.proc.on('exit', (code) => { for (const w of this.waiters.splice(0)) w.reject(new Error(`ocr worker exited ${code}: ${err.trim()}`)); });
  }

  /**
   * Reads the characters in a PNG. `charset` narrows the alphabet: 0 digits, 1 lowercase, 2 uppercase,
   * 3 lower+upper, 4 lower+digits, 5 upper+digits, 6 all letters+digits, or an explicit string.
   */
  read(png: Uint8Array, charset?: number | string): Promise<string> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('ocr timed out')), this.timeoutMs);
      this.waiters.push({ resolve: (s) => { clearTimeout(timer); resolve(s); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      this.proc.stdin.write(JSON.stringify({ png: Buffer.from(png).toString('base64'), charset }) + '\n');
    });
  }

  /** Screenshots `image` (as rendered, so canvas captchas work too) and reads it. */
  async readElement(image: Locator, charset?: number | string): Promise<string> {
    return this.read(await image.screenshot({ type: 'png' }), charset);
  }

  close() { this.proc.stdin.end(); this.proc.kill(); }
}
