// The camouflage matrix's checks beyond the scorecard's eleven (checks.ts): more public detectors,
// real anti-bot vendors' pages, Google's reCAPTCHA v3 score, the TLS and HTTP/2 fingerprint, and a
// page-side coherence probe that says which property gives a Windows (or Linux) persona away.
//
// Same contract as checks.ts: a Check is a page, a wait, a DOM extractor and a PASS rule. Pure: no
// network and no browser here. matrix.ts drives the pages; extra.test.ts runs every parser against
// saved page texts in fixtures/extra/. These checks are not in the scorecard's score (its eleven
// keep their meaning, README "The checks (v1)"); the matrix reports them beside it.

import { parseTurnstile, turnstileTokenLens, type Capture, type Check, type Parsed } from './checks.ts';

const lines = (t: string | undefined) => (t ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
const uniq = <T>(a: T[]) => [...new Set(a)];

// ---------- fingerprint-scan.com ----------

/** The bot signals fingerprint-scan.com lists, by the label it prints. A label is flagged when the
 *  line after it reads `true` (or `Detected` then `true`). */
const FPSCAN_BOT_SIGNALS = ['Webdriver', 'Webdriver Writable', 'Automation Keys Check', 'Selenium Properties', 'CDP Stack Check', 'Playwright Flags', 'Chrome Driver Flags'];

/**
 * fingerprint-scan.com. Its bot score (0-100) is a function of three category totals it prints:
 * Hardware / OS, Browser and Network / proxy, each `+N` points and a level. It names no rule per
 * point, so the totals are the decomposition handle (a change that moves one total moved that
 * category). PASS: a bot score under 50 and no "Looks like a bot". Signals: each category with
 * points, every bot signal that reads true, and a worker or iframe whose CDP check reads true.
 */
export function parseFpscan(c: Capture): Parsed {
  const L = lines(c.text);
  const at = L.findIndex((l) => l === 'Bot score');
  if (at < 0 || !/^\d+$/.test(L[at + 1] ?? '')) return { verdict: null, signals: [] };
  const botScore = Number(L[at + 1]);
  const verdictLine = L.slice(at + 2, at + 5).find((l) => /looks/i.test(l)) ?? '';
  const metrics: Record<string, number> = { bot_score: botScore };
  const signals: string[] = [];
  for (const [label, key] of [['Hardware / OS', 'hardware'], ['Browser', 'browser'], ['Network / proxy', 'network']] as const) {
    const i = L.indexOf(label, at);
    const m = i >= 0 ? /^\+?(-?\d+)$/.exec(L[i + 1] ?? '') : null;
    if (!m) continue;
    metrics[key] = Number(m[1]);
    if (Number(m[1]) > 0) signals.push(`${label} +${m[1]} (${L[i + 2] ?? '?'})`);
  }
  // The bot-signal list: its last heading (the first is the category menu).
  const heads = L.map((l, i) => (/^Bot signals\d+$/.test(l) ? i : -1)).filter((i) => i >= 0);
  const from = heads.length ? heads[heads.length - 1] : -1;
  if (from >= 0) {
    const end = L.findIndex((l, i) => i > from && /^Frequently asked/i.test(l));
    const sec = L.slice(from + 1, end > 0 ? end : undefined);
    for (const name of FPSCAN_BOT_SIGNALS) {
      const i = sec.indexOf(name);
      if (i < 0) continue;
      const v = sec[i + 1] === 'Detected' ? sec[i + 2] : sec[i + 1];
      if (v === 'true') signals.push(`bot signal: ${name}`);
    }
  }
  // Worker and iframe contexts: a CDP check of their own.
  for (const ctx of ['Worker context', 'Iframe context']) {
    const i = L.findIndex((l, j) => j > at && l.startsWith(ctx) && L[j + 1]?.endsWith('Data'));
    if (i < 0) continue;
    const j = L.indexOf('CDP Check', i);
    if (j > 0 && j - i < 30 && L[j + 1] === 'true') signals.push(`${ctx}: CDP Check true`);
  }
  // Before the scan's answer (or when it failed) the page shows "Bot score 0" and "0 signals in 0
  // categories": no verdict yet.
  if (metrics.hardware === undefined || L.some((l) => /^0 signals in 0 categories$/.test(l))) return { verdict: null, signals: [] };
  const bot = /looks like a bot/i.test(verdictLine) || botScore >= 50;
  return { verdict: bot ? 'FAIL' : 'PASS', signals: [`bot score ${botScore}/100${verdictLine ? ` (${verdictLine})` : ''}`, ...signals], metrics };
}

// ---------- rebrowser bot detector ----------

/** The page's own results: the JSON it keeps in a textarea. */
export function rebrowserDetections() {
  const el = document.getElementById('detections-json') as HTMLTextAreaElement | null;
  return el ? el.value : null;
}
/** Tests that only fire on what the client does (a main-world evaluate that touches a page
 *  function, an exposed binding): they read the agent's code, not the browser. Reported, not gated. */
const REBROWSER_CLIENT_SIDE = new Set(['sourceUrlLeak', 'mainWorldExecution', 'exposeFunctionLeak']);
/**
 * bot-detector.rebrowser.net. PASS: no detection rated above 0 other than the client-side ones.
 * Signals: every detection above 0, with its note (client-side ones marked).
 */
export function parseRebrowser(c: Capture): Parsed {
  if (typeof c.extra !== 'string' || !c.extra.trim()) return { verdict: null, signals: [] };
  let list: { type: string; rating: number; note?: string }[];
  try { list = JSON.parse(c.extra); } catch { return { verdict: null, signals: [] }; }
  if (!Array.isArray(list) || !list.length) return { verdict: null, signals: [] };
  const hits = list.filter((d) => Number(d.rating) > 0);
  const browserSide = hits.filter((d) => !REBROWSER_CLIENT_SIDE.has(d.type));
  const note = (s?: string) => String(s ?? '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().slice(0, 120);
  return {
    verdict: browserSide.length ? 'FAIL' : 'PASS',
    signals: hits.map((d) => `${REBROWSER_CLIENT_SIDE.has(d.type) ? '(client) ' : ''}${d.type} ${d.rating}: ${note(d.note)}`),
    metrics: { detections: browserSide.length },
  };
}

// ---------- brotector ----------

/**
 * Brotector (ttlns.github.io/brotector, `?crash=false`): a table of detections, its first row the
 * Average score. PASS: an average of 0 and no detection row. Signals: each detection's name, once.
 */
export function parseBrotector(c: Capture): Parsed {
  const L = lines(c.text);
  const avg = L.find((l) => /^Average\s/.test(l));
  if (!avg) return { verdict: null, signals: [] };
  const cols = avg.split(/\t+/).map((s) => s.trim()).filter(Boolean);
  const average = Number(cols[cols.length - 1]);
  const from = L.indexOf(avg);
  const end = L.findIndex((l, i) => i > from && /^copy as JSON$/i.test(l));
  const names = uniq(L.slice(from + 1, end > 0 ? end : undefined).map((l) => l.split(/\t+/)[0].trim()).filter((n) => n && !/^Detection$/.test(n)));
  const clean = !(average > 0) && !names.length;
  return { verdict: clean ? 'PASS' : 'FAIL', signals: names.map((n) => `detected: ${n}`), metrics: { average: Number.isFinite(average) ? average : -1, detections: names.length } };
}

/**
 * Brotector's default mode: it calls window.open from a detached data: iframe, which crashed the
 * tab's renderer when popups needed no gesture (camouflage wave 3, N2). PASS: the page rendered its
 * table (whatever it found: the crash=false check reads that). A crashed tab has no page to read,
 * so the visit ends with no verdict, which the runner records as FAIL with the crash error.
 */
export function parseBrotectorCrash(c: Capture): Parsed {
  return lines(c.text).some((l) => /^Average\s/.test(l)) ? { verdict: 'PASS', signals: [] } : { verdict: null, signals: [] };
}

// ---------- reCAPTCHA v3 ----------

/**
 * Google's reCAPTCHA v3 demo (recaptcha-demo.appspot.com): the page executes v3 on load, sends the
 * token to its backend and prints the siteverify JSON, whose `score` is Google's 0.0 (bot) to 1.0.
 * The demo key's scores are not a production site's (the page says so), so the number is for
 * comparing cells and phases. PASS: a score of 0.7 or more. Metric: score.
 */
export function parseRecaptcha(c: Capture): Parsed {
  const t = c.text ?? '';
  const m = /"score":\s*([0-9.]+)/.exec(t);
  if (!m) {
    if (/"success":\s*false/.test(t)) return { verdict: 'FAIL', signals: [`siteverify failed: ${(/"error-codes":\s*\[([^\]]*)\]/.exec(t)?.[1] ?? '').slice(0, 80)}`] };
    return { verdict: null, signals: [] };
  }
  const score = Number(m[1]);
  return { verdict: score >= 0.7 ? 'PASS' : 'FAIL', signals: score >= 0.7 ? [] : [`score ${score}`], metrics: { score } };
}

// ---------- TLS and HTTP/2 ----------

/**
 * Google Chrome 155-158 stable as tls.peet.ws sees it (and Chrome for Testing 155 with the image's
 * --disable-field-trial-config): reports/Browser network fingerprint 2026-12-04.md section 2, and
 * re-measured from this repo's runner box on 2026-12-05. JA4 and peetprint sort the extensions, so
 * Chrome's per-connection permutation does not move them; JA3 does, and is not compared.
 */
export const CHROME_TLS = {
  ja4: 't13d1517h2_8daaf6152771_cb7bf5808d99',
  peetprint: 'fc97c1cdfb1409c9a9326c1b726d1dee',
  akamai: '52d84b11737d980aef856699f885ca86',
  /** A top-level navigation's request headers, in Chrome's order (names only). */
  headerOrder: ['sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform', 'upgrade-insecure-requests', 'user-agent', 'accept', 'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-user', 'sec-fetch-dest', 'accept-encoding', 'accept-language', 'priority'],
};
const PLATFORM_OF_UA: [RegExp, string][] = [[/Windows NT/, 'Windows'], [/Macintosh|Mac OS X/, 'macOS'], [/Android/, 'Android'], [/X11; Linux|Linux x86_64/, 'Linux']];
const uaPlatform = (ua: string) => PLATFORM_OF_UA.find(([re]) => re.test(ua))?.[1] ?? '?';

/**
 * tls.peet.ws/api/all, loaded as a top-level page: what the server saw. PASS: JA4, peetprint and
 * the Akamai HTTP/2 hash equal Chrome's (CHROME_TLS), h2, Chrome's header order, and the
 * sec-ch-ua-platform header names the user agent's platform. Signals: each difference; the TCP SYN
 * (the exit's own stack, not the browser's) is reported as info.
 */
export function parseTls(c: Capture): Parsed {
  let j: any;
  try { j = JSON.parse((c.text ?? '').trim()); } catch { return { verdict: null, signals: [] }; }
  if (!j || !j.tls) return { verdict: null, signals: [] };
  const bad: string[] = [], info: string[] = [];
  const ja4 = j.tls.ja4, pp = j.tls.peetprint_hash, ak = j.http2?.akamai_fingerprint_hash;
  if (ja4 !== CHROME_TLS.ja4) bad.push(`JA4 ${ja4} (Chrome: ${CHROME_TLS.ja4})`);
  if (pp !== CHROME_TLS.peetprint) bad.push(`peetprint ${pp}`);
  if (ak !== CHROME_TLS.akamai) bad.push(`Akamai h2 ${ak} (${j.http2?.akamai_fingerprint ?? '?'})`);
  if (j.http_version !== 'h2') bad.push(`HTTP ${j.http_version}`);
  const frame = (j.http2?.sent_frames ?? []).find((f: any) => f.frame_type === 'HEADERS');
  const hs: string[] = (frame?.headers ?? []).filter((h: string) => !h.startsWith(':'));
  const names = hs.map((h) => h.slice(0, h.indexOf(':')).toLowerCase());
  const order = names.filter((n) => CHROME_TLS.headerOrder.includes(n));
  if (order.join(',') !== CHROME_TLS.headerOrder.filter((n) => names.includes(n)).join(',')) bad.push(`header order ${order.join(',')}`);
  const extra = names.filter((n) => !CHROME_TLS.headerOrder.includes(n));
  if (extra.length) bad.push(`extra headers ${extra.join(',')}`);
  const val = (n: string) => { const h = hs.find((x) => x.toLowerCase().startsWith(`${n}:`)); return h ? h.slice(n.length + 1).trim() : ''; };
  const ua = val('user-agent') || j.user_agent || '';
  const chPlatform = val('sec-ch-ua-platform').replace(/"/g, '');
  if (chPlatform && chPlatform !== uaPlatform(ua)) bad.push(`sec-ch-ua-platform "${chPlatform}" under a ${uaPlatform(ua)} user agent`);
  if (/HeadlessChrome/.test(ua)) bad.push('HeadlessChrome in the user agent');
  if (!/Google Chrome/.test(val('sec-ch-ua'))) bad.push(`sec-ch-ua without Google Chrome: ${val('sec-ch-ua').slice(0, 80)}`);
  const syn = j.tcpip?.ip;
  if (syn && typeof syn.ttl === 'number') {
    const initial = syn.ttl > 128 ? 255 : syn.ttl > 64 ? 128 : 64;
    info.push(`(info, the exit's stack) TCP SYN TTL ${syn.ttl} (initial ${initial}: ${initial === 128 ? 'Windows' : 'Linux/macOS'}-class) under a ${uaPlatform(ua)} user agent`);
  }
  return { verdict: bad.length ? 'FAIL' : 'PASS', signals: [...bad, ...info], metrics: { differences: bad.length } };
}

// ---------- anti-bot vendors' own pages ----------

/** What a vendor's block or challenge leaves in the DOM: its iframes and its well-known ids. */
export function vendorMarks() {
  const src = [...document.querySelectorAll('iframe')].map((f) => (f as HTMLIFrameElement).src).filter(Boolean).slice(0, 10);
  return {
    iframes: src,
    pxCaptcha: !!document.getElementById('px-captcha'),
    links: document.querySelectorAll('a[href]').length,
  };
}
type Marks = { iframes?: string[]; pxCaptcha?: boolean; links?: number };
/**
 * A first visit to a site behind DataDome or HUMAN (PerimeterX). PASS: the site's page itself: a
 * 2xx or 3xx, no vendor challenge (a captcha-delivery.com frame, #px-captcha, "Press & Hold",
 * "Access to this page has been denied", DataDome's "blocked"), and a page with links. The exit's
 * reputation weighs as much as the browser here (reports/Browser network fingerprint 2026-12-04.md
 * section 3): read these across cells and phases on the same exit, not alone.
 */
export function parseVendor(c: Capture): Parsed {
  const t = c.text ?? '', m = (c.extra ?? {}) as Marks;
  if (!t && c.status == null && !c.error) return { verdict: null, signals: [] };
  const sig: string[] = [];
  if ((m.iframes ?? []).some((s) => /captcha-delivery\.com/.test(s))) sig.push('DataDome challenge (captcha-delivery frame)');
  if (m.pxCaptcha || /Press & Hold|Press and hold/i.test(t)) sig.push('HUMAN/PerimeterX press-and-hold');
  if (/Access to this page has been denied/i.test(t)) sig.push('HUMAN/PerimeterX "Access to this page has been denied"');
  if (/You have been blocked|have been blocked|Please enable JS and disable any ad blocker/i.test(t)) sig.push('DataDome block text');
  if (/Robot or human\?/i.test(t)) sig.push('"Robot or human?" challenge');
  if (/Just a moment|Verify you are human|Performing security verification/i.test(`${c.title ?? ''}\n${t}`)) sig.push('Cloudflare challenge');
  if (typeof c.status === 'number' && c.status >= 400) sig.push(`HTTP ${c.status}`);
  if (!sig.length && (m.links ?? 0) < 5 && t.length < 400) sig.push(`near-empty page (${t.length} chars, ${m.links ?? 0} links)`);
  if (c.error && !t) sig.push(`navigation: ${c.error.slice(0, 100)}`);
  return { verdict: sig.length ? 'FAIL' : 'PASS', signals: sig };
}

// ---------- the page-side coherence probe ----------

/**
 * Everything a page can read that has to agree with the user agent's platform, read in the page,
 * in a dedicated worker and in a same-origin iframe (async: Playwright awaits it). DOM and JS
 * reads only; no network. Self-contained (serialized into the page).
 */
export async function coherenceProbe() {
  const out: Record<string, unknown> = {};
  const nav: any = navigator;
  out.ua = nav.userAgent;
  out.platform = nav.platform;
  out.uadPlatform = nav.userAgentData?.platform ?? null;
  try {
    out.he = await nav.userAgentData?.getHighEntropyValues(['platform', 'platformVersion', 'architecture', 'bitness', 'model', 'wow64', 'fullVersionList', 'formFactors']);
  } catch (e) { out.he = String(e); }
  out.brands = (nav.userAgentData?.brands ?? []).map((b: any) => `${b.brand} ${b.version}`);
  out.cores = nav.hardwareConcurrency;
  out.memory = nav.deviceMemory;
  try { out.heap = (performance as any).memory?.jsHeapSizeLimit ?? null; } catch { out.heap = null; }
  out.share = typeof nav.share === 'function';
  out.pdfViewer = nav.pdfViewerEnabled;
  out.plugins = nav.plugins?.length ?? null;
  out.screen = { w: screen.width, h: screen.height, aw: screen.availWidth, ah: screen.availHeight, at: (screen as any).availTop, al: (screen as any).availLeft, cd: screen.colorDepth, dpr: devicePixelRatio, ow: outerWidth, oh: outerHeight, iw: innerWidth, ih: innerHeight, sx: screenX, sy: screenY };
  // System colours: Blink's Linux palette paints ActiveText pure red.
  const colors: Record<string, string> = {};
  const el = document.createElement('div');
  document.body.appendChild(el);
  for (const k of ['ActiveText', 'LinkText', 'VisitedText', 'Highlight', 'HighlightText', 'ButtonFace', 'ButtonText', 'Canvas', 'CanvasText', 'Field', 'GrayText', 'Mark', 'AccentColor']) {
    el.style.color = ''; el.style.color = k; colors[k] = getComputedStyle(el).color;
  }
  el.remove();
  out.colors = colors;
  // Fonts installed: a family is there when text drawn in it is not as wide as the fallback's.
  const fonts = ['Segoe UI', 'Segoe UI Emoji', 'Segoe UI Symbol', 'Calibri', 'Cambria', 'Consolas', 'Tahoma', 'Verdana', 'Georgia', 'Trebuchet MS', 'Comic Sans MS', 'Impact', 'Lucida Console', 'Microsoft YaHei', 'MS Gothic', 'Malgun Gothic', 'Gabriola', 'Sylfaen', 'Franklin Gothic Medium', 'Arial', 'Times New Roman', 'Courier New',
    'DejaVu Sans', 'DejaVu Serif', 'DejaVu Sans Mono', 'Liberation Sans', 'Liberation Serif', 'Liberation Mono', 'Noto Sans', 'Noto Color Emoji', 'Ubuntu', 'Cantarell', 'FreeSans', 'Nimbus Sans', 'Bitstream Vera Sans', 'Helvetica Neue', 'Menlo', 'SF Pro Text', 'Apple Color Emoji'];
  const cv = document.createElement('canvas').getContext('2d')!;
  const sample = 'mmmmmmmmmmlli1WwQ@#%&0Oo';
  const width = (f: string) => { cv.font = `72px ${f}`; return cv.measureText(sample).width; };
  const base = { monospace: width('monospace'), serif: width('serif'), 'sans-serif': width('sans-serif') };
  out.fonts = fonts.filter((f) => (Object.keys(base) as (keyof typeof base)[]).some((b) => width(`"${f}", ${b}`) !== base[b]));
  cv.font = '32px sans-serif';
  out.emojiWidth = Math.round(cv.measureText('\u{1F600}\u{1F44D}\u{1F3FD}').width * 100) / 100;
  // WebGL.
  try {
    const gl = document.createElement('canvas').getContext('webgl') as WebGLRenderingContext;
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    out.webgl = { vendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : null, renderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : null, maxTexture: gl.getParameter(gl.MAX_TEXTURE_SIZE), extensions: (gl.getSupportedExtensions() ?? []).length };
  } catch (e) { out.webgl = String(e); }
  try { out.webgpu = nav.gpu ? !!(await nav.gpu.requestAdapter()) : 'no navigator.gpu'; } catch (e) { out.webgpu = String(e); }
  // Media: Widevine is in every desktop Google Chrome (Windows, macOS, Linux); Chromium and Chrome
  // for Testing have none. HEVC plays on Windows Chrome with a GPU decoder.
  const cfg = [{ initDataTypes: ['cenc'], videoCapabilities: [{ contentType: 'video/mp4; codecs="avc1.42E01E"' }] }];
  try { await nav.requestMediaKeySystemAccess('com.widevine.alpha', cfg); out.widevine = true; } catch (e: any) { out.widevine = String(e?.name ?? e); }
  const v = document.createElement('video');
  out.codecs = { h264: v.canPlayType('video/mp4; codecs="avc1.42E01E"'), aac: v.canPlayType('audio/mp4; codecs="mp4a.40.2"'), hevc: v.canPlayType('video/mp4; codecs="hvc1.1.6.L93.B0"'), av1: v.canPlayType('video/mp4; codecs="av01.0.05M.08"') };
  try { const m: any = await nav.keyboard?.getLayoutMap(); out.keyboard = m ? { size: m.size, intlYen: m.has('IntlYen'), intlRo: m.has('IntlRo'), intlBackslash: m.has('IntlBackslash') } : null; } catch (e) { out.keyboard = String(e); }
  try { const vs = speechSynthesis.getVoices(); out.voices = vs.slice(0, 4).map((x) => x.name); out.voiceCount = vs.length; } catch { out.voices = null; }
  out.chrome = typeof (window as any).chrome === 'object' ? Object.keys((window as any).chrome).sort() : null;
  out.tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  // A dedicated worker and a same-origin iframe: what they say of the platform.
  try {
    const src = 'onmessage=async()=>{const n=navigator;let he=null;try{he=await n.userAgentData.getHighEntropyValues(["platform","platformVersion"])}catch(e){}postMessage({ua:n.userAgent,platform:n.platform,uad:n.userAgentData&&n.userAgentData.platform,he,cores:n.hardwareConcurrency,memory:n.deviceMemory})}';
    const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
    out.worker = await new Promise((ok) => { w.onmessage = (e) => ok(e.data); w.onerror = (e) => ok(`error ${e.message}`); w.postMessage(0); setTimeout(() => ok('timeout'), 5000); });
    w.terminate();
  } catch (e) { out.worker = String(e); }
  try {
    const f = document.createElement('iframe');
    document.body.appendChild(f);
    const fn: any = (f.contentWindow as any).navigator;
    out.iframe = { platform: fn.platform, uad: fn.userAgentData?.platform, ua: fn.userAgent === nav.userAgent };
    f.remove();
  } catch (e) { out.iframe = String(e); }
  return out;
}

const WINDOWS_FONTS = ['Segoe UI', 'Segoe UI Emoji', 'Segoe UI Symbol', 'Calibri', 'Cambria', 'Consolas', 'Tahoma', 'Verdana', 'Georgia', 'Trebuchet MS', 'Lucida Console', 'Gabriola', 'Sylfaen', 'Franklin Gothic Medium'];
const LINUX_ONLY_FONTS = ['DejaVu Sans', 'DejaVu Serif', 'DejaVu Sans Mono', 'Liberation Sans', 'Liberation Serif', 'Liberation Mono', 'Noto Color Emoji', 'Ubuntu', 'Cantarell', 'FreeSans', 'Nimbus Sans', 'Bitstream Vera Sans'];
const NAV_PLATFORM: Record<string, RegExp> = { Windows: /^Win32$/, Linux: /^Linux x86_64$/, macOS: /^MacIntel$/ };

/**
 * The coherence probe's rule. PASS: everything a page reads agrees with the user agent's platform,
 * in the page, a worker and an iframe, and the browser looks like Google Chrome on it:
 *   - navigator.platform and userAgentData.platform (and the high-entropy platform) name it;
 *   - Windows: at least 8 of its 14 own fonts, none of the Linux-only ones, ActiveText not red,
 *     a Direct3D11 WebGL renderer;
 *   - Linux: no Windows-only font beyond the metric aliases (Arial, Times New Roman, Courier New);
 *   - Widevine answers (every desktop Google Chrome has it);
 *   - the brands name Google Chrome.
 * Signals: each disagreement, by the property that shows it.
 */
export function parseCoherence(c: Capture): Parsed {
  const p = c.extra as any;
  if (!p || typeof p !== 'object' || !p.ua) return { verdict: null, signals: [] };
  const want = uaPlatform(String(p.ua));
  const bad: string[] = [];
  const re = NAV_PLATFORM[want];
  if (re && !re.test(String(p.platform))) bad.push(`navigator.platform "${p.platform}" (page)`);
  if (p.uadPlatform !== want) bad.push(`userAgentData.platform "${p.uadPlatform}" (page)`);
  if (p.he && typeof p.he === 'object' && p.he.platform !== want) bad.push(`getHighEntropyValues platform "${p.he.platform}"`);
  const w = p.worker;
  if (w && typeof w === 'object') {
    if (re && !re.test(String(w.platform))) bad.push(`navigator.platform "${w.platform}" (worker)`);
    if (w.uad !== want) bad.push(`userAgentData.platform "${w.uad}" (worker)`);
    if (w.ua !== p.ua) bad.push('userAgent differs in a worker');
    if (w.cores !== p.cores) bad.push(`hardwareConcurrency ${w.cores} in a worker, ${p.cores} in the page`);
  } else bad.push(`worker: ${String(w).slice(0, 60)}`);
  const f = p.iframe;
  if (f && typeof f === 'object') {
    if (re && !re.test(String(f.platform))) bad.push(`navigator.platform "${f.platform}" (iframe)`);
    if (f.uad !== want) bad.push(`userAgentData.platform "${f.uad}" (iframe)`);
  }
  const fonts: string[] = Array.isArray(p.fonts) ? p.fonts : [];
  if (want === 'Windows') {
    const own = WINDOWS_FONTS.filter((x) => fonts.includes(x));
    if (own.length < 8) bad.push(`Windows fonts ${own.length}/${WINDOWS_FONTS.length} (${own.join(', ') || 'none'})`);
    const lin = LINUX_ONLY_FONTS.filter((x) => fonts.includes(x));
    if (lin.length) bad.push(`Linux-only fonts under Windows: ${lin.join(', ')}`);
    if (/^rgb\(255, 0, 0\)$/.test(String(p.colors?.ActiveText))) bad.push('CSS ActiveText is pure red (Blink\'s Linux palette)');
    const r = String(p.webgl?.renderer ?? '');
    if (!/Direct3D11|D3D11/.test(r)) bad.push(`WebGL renderer "${r.slice(0, 60)}" under Windows`);
  } else if (want === 'Linux') {
    const win = WINDOWS_FONTS.filter((x) => fonts.includes(x) && !['Calibri', 'Cambria'].includes(x));
    if (win.length) bad.push(`Windows-only fonts under Linux: ${win.join(', ')}`);
  }
  if (p.widevine !== true) bad.push(`no Widevine (${String(p.widevine).slice(0, 40)})`);
  if (!(p.brands ?? []).some((b: string) => /^Google Chrome /.test(b))) bad.push(`brands ${(p.brands ?? []).join(', ')}`);
  return { verdict: bad.length ? 'FAIL' : 'PASS', signals: bad, metrics: { disagreements: bad.length } };
}

// ---------- the list ----------

/** The matrix's checks beyond the scorecard's, in run order. */
export const EXTRA_CHECKS: Check[] = [
  { id: 'coherence', label: 'platform coherence (page probe)', url: 'https://example.com/', minMs: 1_500, maxMs: 20_000, failIsFinal: true, extract: coherenceProbe, parse: parseCoherence },
  { id: 'tls', label: 'TLS/JA4 + HTTP/2 vs Chrome', url: 'https://tls.peet.ws/api/all', minMs: 500, maxMs: 20_000, failIsFinal: true, parse: parseTls },
  { id: 'fpscan', label: 'fingerprint-scan.com', url: 'https://fingerprint-scan.com/', minMs: 15_000, maxMs: 45_000, failIsFinal: true, parse: parseFpscan },
  { id: 'rebrowser', label: 'rebrowser bot detector', url: 'https://bot-detector.rebrowser.net/', minMs: 10_000, maxMs: 30_000, failIsFinal: true, extract: rebrowserDetections, parse: parseRebrowser },
  { id: 'brotector', label: 'brotector (crash=false)', url: 'https://ttlns.github.io/brotector/?crash=false', minMs: 8_000, maxMs: 25_000, failIsFinal: true, parse: parseBrotector },
  { id: 'brotector_crash', label: 'brotector default (crash) mode', url: 'https://ttlns.github.io/brotector/', minMs: 6_000, maxMs: 20_000, failIsFinal: true, parse: parseBrotectorCrash },
  // The same non-interactive widget with a 90 s window, meant as a browser's first visit to
  // Cloudflare (--checks turnstile_cold,...): the first challenge a fresh Chromium runs downloads
  // and compiles Cloudflare's challenge script through the exit, and its time to a token is the
  // metric (Attempt.ms). checks.ts's cf_turnstile_ni keeps its 25 s window.
  { id: 'turnstile_cold', label: 'CF Turnstile non-interactive, first visit (90 s)', url: 'https://peet.ws/turnstile-test/non-interactive.html', minMs: 2_000, maxMs: 90_000, failIsFinal: false, extract: turnstileTokenLens, parse: parseTurnstile },
  { id: 'recaptcha_v3', label: 'reCAPTCHA v3 score (demo)', url: 'https://recaptcha-demo.appspot.com/recaptcha-v3-request-scores.php', minMs: 6_000, maxMs: 30_000, failIsFinal: true, parse: parseRecaptcha },
  { id: 'dd_etsy', label: 'DataDome: etsy.com', url: 'https://www.etsy.com/', minMs: 6_000, maxMs: 20_000, failIsFinal: true, extract: vendorMarks, parse: parseVendor },
  { id: 'dd_tripadvisor', label: 'DataDome: tripadvisor.com', url: 'https://www.tripadvisor.com/', minMs: 6_000, maxMs: 20_000, failIsFinal: true, extract: vendorMarks, parse: parseVendor },
  { id: 'px_zillow', label: 'HUMAN/PerimeterX: zillow.com', url: 'https://www.zillow.com/', minMs: 6_000, maxMs: 20_000, failIsFinal: true, extract: vendorMarks, parse: parseVendor },
  { id: 'px_walmart', label: 'HUMAN/PerimeterX: walmart.com', url: 'https://www.walmart.com/', minMs: 6_000, maxMs: 20_000, failIsFinal: true, extract: vendorMarks, parse: parseVendor },
  // Kasada answers a client it does not trust with a 429 and an empty page that only runs its script.
  { id: 'ks_kick', label: 'Kasada: kick.com', url: 'https://kick.com/', minMs: 8_000, maxMs: 25_000, failIsFinal: true, extract: vendorMarks, parse: parseVendor },
];
