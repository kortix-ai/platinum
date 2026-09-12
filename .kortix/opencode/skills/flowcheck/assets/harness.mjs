// flowcheck harness — records a flow script, then cuts a DIRECTED video:
// every log() step becomes a captioned shot, dead air between steps is
// time-compressed (montage), and a PASS/FAIL stamp is burned in.
//
// Usage:  node harness.mjs [/qa/flow.mjs]
// Env:    DASH_URL, VERCEL_BYPASS, QA_USER / QA_PASS, VIDEO_DIR (default /qa/out),
//         MAX_CUT_SECONDS (default 40)
// Flow contract: default-export `async ({ page, context, log }) => {}`; throw = FAIL.
// Direct with log(): call it before every beat — each log() starts a new shot and
// its text is the on-screen caption. Hold ~1s on outcomes so the viewer sees them.
// Output: VIDEO_DIR/flow.webm (raw) + flow.mp4 (directed cut, H.264/Slack-playable),
//         status.json, steps.log, fail.png (on failure).

import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const flowPath = process.argv[2] ?? '/qa/flow.mjs';
const OUT = process.env.VIDEO_DIR ?? '/qa/out';
const MAX_CUT = Number(process.env.MAX_CUT_SECONDS ?? 40);
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

const consoleErrors = [];
const netErrors = [];
const steps = []; // {t: seconds since recording start, label, linger}
let t0 = Date.now();
// log(label)               — normal shot: ≤2s real-time, longer = fast-forward blip
// log(label, {linger: N})  — the LAST N seconds (default 4) of this shot play in
//                            real time (animations, reveals, info worth reading);
//                            only the wait before them gets compressed.
const log = (m, opts) => {
  const line = `[${new Date().toISOString()}] ${m}`;
  console.log(line);
  fs.appendFileSync(`${OUT}/steps.log`, line + '\n');
  const linger = opts?.linger === true ? 4 : Math.max(0, Number(opts?.linger) || 0);
  steps.push({ t: (Date.now() - t0) / 1000, label: String(m), linger });
};

const browser = await chromium.launch({
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
});
const headers = {};
if (process.env.VERCEL_BYPASS) {
  headers['x-vercel-protection-bypass'] = process.env.VERCEL_BYPASS;
  headers['x-vercel-set-bypass-cookie'] = 'true';
}
const context = await browser.newContext({
  viewport: { width: 1280, height: 720 },
  recordVideo: { dir: OUT, size: { width: 1280, height: 720 } },
  extraHTTPHeaders: headers,
});
t0 = Date.now(); // video clock starts with the context
const page = await context.newPage();
// Attribute every error to the step and page it happened on — otherwise a reader
// cannot tell a real defect from pre-auth bootstrap noise (e.g. the /v1/auth/me
// 401s the login screen always fires before a session cookie exists).
const where = () => ({ step: steps.length ? steps[steps.length - 1].label : 'boot', url: page.url() });
page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push({ text: m.text(), ...where() }); });
page.on('requestfailed', (r) => netErrors.push({ text: `${r.method()} ${r.url()} -> ${r.failure()?.errorText}`, ...where() }));
page.on('response', (r) => {
  const s = r.status();
  if (s >= 400) netErrors.push({ text: `${r.request().method()} ${r.url()} -> HTTP ${s}`, ...where(), server_error: s >= 500 });
});

// A broken rig must never be reported as a broken product. These are OUR problems:
// the guest can't reach the target (host egress), or the target is behind Vercel SSO
// because the bypass is missing. Both surface as generic selector/goto timeouts.
function blockedReason(e) {
  const m = String(e?.message ?? e);
  if (/vercel\.com\/(sso|login)/.test(m) || /vercel\.com\/sso/.test(page.url())) {
    return 'Vercel SSO wall — VERCEL_BYPASS missing or rejected. The product was never reached.';
  }
  if (/ERR_CONNECTION_REFUSED|ERR_CONNECTION_TIMED_OUT|ERR_NAME_NOT_RESOLVED|ERR_INTERNET_DISCONNECTED|ERR_ADDRESS_UNREACHABLE/.test(m)) {
    return `Sandbox could not reach the target (${m.match(/ERR_[A-Z_]+/)?.[0]}) — host egress problem, not a product defect. Check for a stale nft redirect on the host.`;
  }
  return null;
}

let ok = true;
let blocked = null;
let error = null;
const started = Date.now();
try {
  const mod = await import(flowPath);
  await mod.default({ page, context, log });
  log('done');
} catch (e) {
  ok = false;
  error = String(e?.stack ?? e);
  blocked = blockedReason(e);
  log(`${blocked ? 'BLOCKED' : 'FAILED'}: ${e}`.slice(0, 120));
  try { await page.screenshot({ path: `${OUT}/fail.png` }); } catch {}
}

const video = page.video();
await context.close(); // recordVideo only flushes here
await browser.close();
fs.renameSync(await video.path(), `${OUT}/flow.webm`);

// ---- director's cut -------------------------------------------------------
const probe = (f) => Number(execFileSync('ffprobe',
  ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f]).toString().trim());
const FONT = [
  '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  '/usr/share/fonts/truetype/liberation2/LiberationSans-Bold.ttf',
].find((f) => fs.existsSync(f));
const esc = (s) => s.replace(/[^a-zA-Z0-9 ._@/-]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);

function directorsCut() {
  const D = probe(`${OUT}/flow.webm`);
  if (!(D > 0)) throw new Error('unprobeable webm');
  // shot list: [start, end, label, linger] from the log() timeline
  const cuts = steps.filter((s) => s.t < D);
  if (!cuts.length || cuts[0].t > 0.5) cuts.unshift({ t: 0, label: cuts.length ? 'start' : 'flow', linger: 0 });
  const shots = cuts.map((s, i) => ({
    a: Math.min(s.t, D), b: Math.min(i + 1 < cuts.length ? cuts[i + 1].t : D, D),
    label: esc(s.label), linger: s.linger ?? 0,
  })).filter((sh) => sh.b - sh.a > 0.05);

  // pacing: seamless by default (≤2s real-time, longer = fast-forward blip), but a
  // lingered shot keeps its LAST `linger` seconds at 1x — compress the wait, play the payoff.
  const parts = [];
  const maps = [];
  let vi = 0;
  // Captions never cover the app: every frame gets a BAR_H matte strip below the
  // page, and the caption (+ fast-forward marker) is drawn into that strip.
  const BAR_H = 64;
  const seg = (a, b, speed, label, ff) => {
    const bar = `,pad=iw:ih+${BAR_H}:0:0:color=0x101014`;
    const cap = FONT
      ? `,drawtext=fontfile=${FONT}:text='${ff ? '>> ' : ''}${label}':x=24:y=h-44:fontsize=25:fontcolor=0xe8e8ea`
      : '';
    parts.push(`[0:v]trim=start=${a.toFixed(3)}:end=${b.toFixed(3)},setpts=(PTS-STARTPTS)/${speed.toFixed(4)}${bar}${cap}[v${vi}]`);
    maps.push(`[v${vi}]`);
    vi += 1;
  };
  shots.forEach((sh) => {
    const d = sh.b - sh.a;
    if (sh.linger > 0) {
      const tail = Math.min(d, sh.linger);
      const head = d - tail;
      if (head > 0.3) {
        const ht = Math.min(1.5, 1.2 + head * 0.05);
        seg(sh.a, sh.a + head, head / ht, sh.label, true);
      } else if (head > 0) {
        seg(sh.a, sh.a + head, 1, sh.label, false);
      }
      seg(sh.a + head, sh.b, 1, sh.label, false);
    } else {
      const target = d <= 2 ? d : Math.min(2.5, 1.2 + d * 0.08);
      seg(sh.a, sh.b, d / target, sh.label, d / target > 1.15);
    }
  });
  // verdict badge lives in the matte bar too, right-aligned — never over the page
  const verdict = ok ? 'PASS' : blocked ? 'BLOCKED' : 'FAIL';
  const vcolor = ok ? '0x16a34a' : blocked ? '0xd97706' : '0xdc2626';
  const badge = FONT
    ? `,drawtext=fontfile=${FONT}:text='${verdict}':x=w-tw-24:y=h-45:fontsize=26:fontcolor=white:box=1:boxcolor=${vcolor}:boxborderw=8`
    : '';
  const graph = `${parts.join(';')};${maps.join('')}concat=n=${maps.length}:v=1:a=0,fps=25${badge}[vout]`;
  execFileSync('ffmpeg', ['-y', '-i', `${OUT}/flow.webm`, '-filter_complex', graph, '-map', '[vout]',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-preset', 'veryfast', '-crf', '23',
    `${OUT}/flow.mp4`], { stdio: 'ignore' });
  // hard cap: if the cut still overruns, uniform-compress to MAX_CUT
  const cutD = probe(`${OUT}/flow.mp4`);
  if (cutD > MAX_CUT) {
    const f = MAX_CUT / cutD;
    execFileSync('ffmpeg', ['-y', '-i', `${OUT}/flow.mp4`, '-vf', `setpts=PTS*${f.toFixed(4)},fps=25`,
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-preset', 'veryfast', '-crf', '23',
      '-an', `${OUT}/flow-cut.mp4`], { stdio: 'ignore' });
    fs.renameSync(`${OUT}/flow-cut.mp4`, `${OUT}/flow.mp4`);
  }
  return { raw_s: D, cut_s: probe(`${OUT}/flow.mp4`), shots: shots.length };
}

let cut = null;
try {
  cut = directorsCut();
} catch (e) {
  // fall back to a plain transcode — a video must always come out
  fs.appendFileSync(`${OUT}/steps.log`, `directors-cut failed, plain transcode: ${e}\n`);
  try {
    execFileSync('ffmpeg', ['-y', '-i', `${OUT}/flow.webm`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart', '-preset', 'veryfast', '-crf', '24', `${OUT}/flow.mp4`], { stdio: 'ignore' });
  } catch {}
}

// GitHub renders a GIF inline in a PR comment but treats an mp4 as a link, so a
// PR-bound report needs both. Keep it under GitHub's 10MB image ceiling by
// stepping the width down until it fits.
let gif = null;
if (fs.existsSync(`${OUT}/flow.mp4`)) {
  for (const [w, fps] of [[900, 10], [720, 8], [560, 6]]) {
    try {
      const filters = `fps=${fps},scale=${w}:-1:flags=lanczos`;
      execFileSync('ffmpeg', ['-y', '-i', `${OUT}/flow.mp4`, '-vf', `${filters},palettegen=stats_mode=diff`,
        `${OUT}/palette.png`], { stdio: 'ignore' });
      execFileSync('ffmpeg', ['-y', '-i', `${OUT}/flow.mp4`, '-i', `${OUT}/palette.png`,
        '-lavfi', `${filters}[x];[x][1:v]paletteuse=dither=bayer:bayer_scale=3`,
        '-loop', '0', `${OUT}/flow.gif`], { stdio: 'ignore' });
      const bytes = fs.statSync(`${OUT}/flow.gif`).size;
      if (bytes <= 9_500_000) { gif = { path: `${OUT}/flow.gif`, bytes, width: w, fps }; break; }
    } catch (e) {
      fs.appendFileSync(`${OUT}/steps.log`, `gif encode failed at ${w}px: ${e}\n`);
      break;
    }
  }
  try { fs.rmSync(`${OUT}/palette.png`, { force: true }); } catch {}
}

// Known-benign: the dashboard probes /v1/auth/me before a session cookie exists,
// so the login screen ALWAYS emits 401s. Split them out instead of making every
// verdict argue about them.
const preAuth = (e) => /\/v1\/auth\/me|\/api\/auth\//.test(e.text) && / 401|401 /.test(e.text);
const realNet = netErrors.filter((e) => !preAuth(e));
const noise = netErrors.filter(preAuth);

fs.writeFileSync(`${OUT}/status.json`, JSON.stringify({
  ok,
  blocked,          // non-null => OUR rig failed, NOT the product. Report BLOCKED, never FAIL.
  error,
  duration_ms: Date.now() - started,
  cut,
  gif,              // {path,bytes,width,fps} — inline-playable in a GitHub PR comment
  steps,
  console_errors: consoleErrors.slice(0, 50),
  network_errors: realNet.slice(0, 50),
  benign_preauth_401s: noise.length,
  video: fs.existsSync(`${OUT}/flow.mp4`) ? `${OUT}/flow.mp4` : `${OUT}/flow.webm`,
}, null, 2));
fs.appendFileSync(`${OUT}/steps.log`, `DONE ok=${ok}\n`);
process.exit(ok ? 0 : 1);
