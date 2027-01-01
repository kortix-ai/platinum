// The camouflage scorecard's detector checks: what each page is, when its verdict is ready, and
// the exact rule that turns its page text into PASS or FAIL (verify/stealth/README.md).
//
// Pure: no network, no browser. scorecard.ts drives the pages; scorecard.test.ts runs every
// parser against saved page texts in fixtures/. The parsing is ported from the first stealth
// benchmark (parse.py, raw.mjs) whose verdicts were checked by hand against the screenshots.

export type Verdict = 'PASS' | 'FAIL';

/** What one page visit hands a parser. Every field but `text` may be missing (raw CDP has no status). */
export interface Capture {
  text: string;
  title?: string;
  status?: number | null;
  finalUrl?: string;
  /** The result of the check's `extract` function, run in the page (DOM only). */
  extra?: unknown;
  error?: string;
}

export interface Parsed {
  /** null: the page shows no verdict (yet). The runner keeps polling until maxMs, then records FAIL. */
  verdict: Verdict | null;
  /** What flagged, in the detector's own words. Empty on a clean PASS. */
  signals: string[];
  /** Numbers worth trending (creepjs percentages, fingerprint.com suspect score). */
  metrics?: Record<string, number>;
}

export interface Check {
  id: string;
  label: string;
  url: string;
  /** Never read a verdict before this much time on the page: detectors fill in as their tests finish. */
  minMs: number;
  /** Give up here; a page still without a verdict is a FAIL ("no verdict"). */
  maxMs: number;
  /**
   * true: a FAIL read after minMs is final and polling stops. false: a FAIL can still turn into a
   * PASS (a Cloudflare challenge clears, a Turnstile token arrives), so polling runs to maxMs.
   */
  failIsFinal: boolean;
  /** Runs in the page (Playwright main world, or a raw CDP isolated world): DOM reads only. */
  extract?: () => unknown;
  /**
   * Click the Turnstile checkbox once if the check has not passed this long after the visit began.
   * The managed widget waits for a click on every browser, a stock headful Chrome with no CDP
   * included, so a no-click empty token is not a camouflage fail; failing after a click is.
   */
  clickAfterMs?: number;
  parse: (c: Capture) => Parsed;
}

const lines = (t: string | undefined) => (t ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
const uniq = <T>(a: T[]) => [...new Set(a)];
const num = (re: RegExp, s: string) => { const m = re.exec(s); return m ? Number(m[1]) : undefined; };

// ---------- DOM extractors (serialized into the page: self-contained, no closures) ----------

/** Every table row with 2+ cells: its name, then each later cell's text and class (sannysoft marks results by class). */
export function tableRows() {
  return [...document.querySelectorAll('tr')].map((tr) => {
    const tds = [...tr.querySelectorAll('td')] as HTMLElement[];
    if (tds.length < 2) return null;
    return {
      name: tds[0].innerText.trim().slice(0, 80),
      cells: tds.slice(1).map((td) => ({ t: td.innerText.trim().slice(0, 160), c: td.className })),
      trc: tr.className,
    };
  }).filter(Boolean);
}

/**
 * CreepJS's lie count and the extension it names (window.Fingerprint, which the page sets once it is
 * done). The page no longer prints its lies, so they are read off that global; an isolated world (the
 * raw client) cannot see a page's global, so a script of the page's own world copies the two into an
 * attribute, which is read and removed. null until the page has set it.
 */
export function creepjsFingerprint() {
  const root = document.documentElement;
  const s = document.createElement('script');
  s.textContent = 'document.documentElement.setAttribute("data-pt-creep", JSON.stringify(window.Fingerprint ? '
    + '{ lies: window.Fingerprint.lies ? window.Fingerprint.lies.totalLies : null, '
    + 'extension: window.Fingerprint.resistance ? window.Fingerprint.resistance.extension || null : null } : null))';
  root.appendChild(s);
  s.remove();
  const v = root.getAttribute('data-pt-creep');
  root.removeAttribute('data-pt-creep');
  return v ? JSON.parse(v) : null;
}

/** The length of every Turnstile response field on the page: a token is a non-empty value. */
export function turnstileTokenLens() {
  return [...document.querySelectorAll('[name="cf-turnstile-response"]')].map((i) => ((i as HTMLInputElement).value || '').length);
}

// ---------- parsers: one per check, each with its PASS rule ----------

type Row = { name: string; cells: { t: string; c: string }[]; trc: string };

/**
 * bot.sannysoft.com. PASS: the result table rendered (20+ rows) and no cell or row carries the
 * `failed` or `warn` class. Signals: `unmasked: ...` when Chromium's own identity shows (see below),
 * then each failed/warn row and its value.
 */
export function parseSannysoft(c: Capture): Parsed {
  const rows = (Array.isArray(c.extra) ? c.extra : []) as Row[];
  if (rows.length < 20) return { verdict: null, signals: [] };
  const bad: string[] = [];
  for (const r of rows) {
    const cls = `${r.cells.map((x) => x.c).join(' ')} ${r.trc ?? ''}`;
    if (/\b(failed|warn)\b/.test(cls)) bad.push(`${r.name.replace(/\s+/g, ' ')}=${(r.cells.at(-1)?.t ?? '').slice(0, 60)} (${/\bfailed\b/.test(cls) ? 'failed' : 'warn'})`);
  }
  // A browser whose stealth layer never applied (an intermittent product failure, not a detector
  // change): Chromium's own HeadlessChrome UA or SwiftShader renderer shows through. Flagged so a
  // score drop from it reads as that, in the runner's notes.
  const unmasked: string[] = [];
  if (rows.some((r) => r.cells.some((x) => /HeadlessChrome\//.test(x.t)))) unmasked.push('HeadlessChrome UA');
  if (/SwiftShader/i.test(rows.find((r) => /^WebGL Renderer/.test(r.name))?.cells[0]?.t ?? '')) unmasked.push('SwiftShader WebGL renderer');
  return { verdict: bad.length ? 'FAIL' : 'PASS', signals: [...unmasked.map((u) => `unmasked: ${u}`), ...bad], metrics: { failed_or_warn: bad.length, unmasked: unmasked.length ? 1 : 0 } };
}

/**
 * CreepJS. PASS: `0% headless` AND `0% stealth` AND no lies AND no extension named (its Resistance
 * section names one, such as "puppeteer-extra", from the pattern of APIs that lie). The lies are
 * window.Fingerprint's count (creepjsFingerprint): the page stopped printing `lies (N)`, which is
 * how 204 lies once read as a pass. `like headless` is reported (metric and signal) but does not
 * gate: a real headful Chrome on a fresh Linux box reads 30-50% there too.
 * Signals: any non-zero percentage, the lie count and the extension.
 */
export function parseCreepjs(c: Capture): Parsed {
  const t = c.text ?? '';
  const likeHeadless = num(/(\d+)% like headless:/, t);
  const headless = num(/(?<!like )\b(\d+)% headless:/, t);
  const stealth = num(/(\d+)% stealth:/, t);
  const fp = (c.extra && typeof c.extra === 'object' ? c.extra : null) as { lies?: unknown; extension?: unknown } | null;
  // The count from the page's global, else from text that still prints it; neither yet: no verdict.
  const lies = typeof fp?.lies === 'number' ? fp.lies : num(/lies \((\d+)\)/i, t);
  if (headless === undefined || stealth === undefined) return { verdict: null, signals: [] };
  // Both percentages at 0: a pass needs the lie count, which the page sets last.
  if (lies === undefined && headless === 0 && stealth === 0) return { verdict: null, signals: [] };
  const extension = typeof fp?.extension === 'string' && fp.extension ? fp.extension : /\bextension: ([^\n]+)/.exec(t)?.[1]?.trim();
  const named = extension && !/^(unknown|blocked|none)$/i.test(extension) ? extension : undefined;
  const signals: string[] = [];
  if (headless) signals.push(`headless ${headless}%`);
  if (stealth) signals.push(`stealth ${stealth}%`);
  if (likeHeadless) signals.push(`like-headless ${likeHeadless}%`);
  if (lies) signals.push(`lies ${lies}`);
  if (named) signals.push(`extension ${named}`);
  const metrics: Record<string, number> = { headless, stealth };
  if (lies !== undefined) metrics.lies = lies;
  if (likeHeadless !== undefined) metrics.like_headless = likeHeadless;
  return { verdict: headless === 0 && stealth === 0 && lies === 0 && !named ? 'PASS' : 'FAIL', signals, metrics };
}

/**
 * browserscan.net/bot-detection. PASS: the line after `Test Results:` is `Normal` AND no sub-test
 * line reads Robot, Abnormal, Suspicious or Detected. Signals: `<test>=<word>` for each.
 */
export function parseBrowserscan(c: Capture): Parsed {
  const L = lines(c.text);
  const i = L.indexOf('Test Results:');
  if (i < 0 || i + 1 >= L.length) return { verdict: null, signals: [] };
  const verdict = L[i + 1];
  const flagged = L.flatMap((l, j) => (j > 0 && /^(Robot|Abnormal|Suspicious|Detected)$/.test(l) ? [`${L[j - 1]}=${l}`] : []));
  const signals = verdict === 'Normal' ? flagged : [`result=${verdict}`, ...flagged];
  return { verdict: verdict === 'Normal' && !flagged.length ? 'PASS' : 'FAIL', signals };
}

/**
 * BotD (FingerprintJS open source). PASS: the page's `Detection result` JSON says `"bot": false`
 * (the headline reads `You are not a bot.`; a bot reads `<botKind> detected.`) AND no detector
 * reports `"bot": true`. Signals: the botKind, then each detector that fired.
 */
export function parseBotd(c: Capture): Parsed {
  const t = c.text ?? '';
  const res = /Detection result:\s*\{\s*"bot":\s*(true|false)(?:,\s*"botKind":\s*"(\w+)")?/.exec(t);
  const head = /^(You are not a bot\.|\w+ detected\.|You are a bot[^\n]*)$/m.exec(t)?.[1];
  if (!res && !head) return { verdict: null, signals: [] };
  const bot = res ? res[1] === 'true' : head !== 'You are not a bot.';
  const bots = [...t.matchAll(/"(detect\w+)": \{\s*"bot": true/g)].map((x) => x[1]);
  const kind = res?.[2] ?? (bot && head ? head.replace(/ detected\.$/, '') : undefined);
  return { verdict: !bot && !bots.length ? 'PASS' : 'FAIL', signals: [...(kind ? [`botKind=${kind}`] : []), ...bots] };
}

/**
 * pixelscan.net/fingerprint-check. PASS: `Your Browser Fingerprint is consistent` AND `No automated
 * behavior detected`. Signals: the headline when inconsistent, and each tile that fired
 * (Timezone spoofed, Masking detected, Proxy detected, automated behavior). A detected proxy is a
 * signal, not a fail on its own: the no-proxy configs exit from a datacenter.
 */
export function parsePixelscan(c: Capture): Parsed {
  const t = c.text ?? '';
  const head = /Your Browser Fingerprint is (consistent|inconsistent)/.exec(t)?.[1];
  const bot = /\b(No automated behavior detected|Automated behavior detected)\b/i.exec(t)?.[1];
  if (!head || !bot) return { verdict: null, signals: [] };
  const humanBot = /^No /i.test(bot);
  const signals: string[] = [];
  if (head === 'inconsistent') signals.push('fingerprint inconsistent');
  for (const l of lines(t)) {
    if (l.length > 60) continue;
    if (/spoofed$/i.test(l) || /^(?!No )\w[\w ]* detected$/i.test(l)) {
      if (/^(No |Proxy Checker)/i.test(l)) continue;
      signals.push(l);
    }
  }
  return { verdict: head === 'consistent' && humanBot ? 'PASS' : 'FAIL', signals: uniq(signals) };
}

/**
 * deviceandbrowserinfo.com/are_you_a_bot. PASS: the page's JSON says `"isBot": false` (the text
 * reads `You are human!`). Signals: every detail flag that is true, except the `isBot` summary.
 */
export function parseDabi(c: Capture): Parsed {
  const t = c.text ?? '';
  const isBot = /"isBot":\s*(true|false)/.exec(t)?.[1];
  const head = /You are (a bot|human)/.exec(t)?.[1];
  if (!isBot && !head) return { verdict: null, signals: [] };
  const bot = isBot ? isBot === 'true' : head === 'a bot';
  const trues = [...t.matchAll(/"(\w+)":\s*true/g)].map((x) => x[1]).filter((k) => k !== 'isBot');
  return { verdict: bot ? 'FAIL' : 'PASS', signals: uniq(trues) };
}

const FP_GATES = ['Bot', 'VPN', 'Browser Tampering', 'Developer Tools', 'Virtual Machine'] as const;
const FP_INFO = ['Proxy Detection', 'Incognito Mode'] as const;

/**
 * demo.fingerprint.com/playground (Smart Signals). PASS: Bot, VPN, Browser Tampering, Developer
 * Tools and Virtual Machine all read `Not detected`. Proxy Detection and the suspect score are
 * reported but do not gate: they judge the exit IP's reputation, not the browser.
 * Signals: each gating tile that is not `Not detected` (with bot_type / vpn_methods from the
 * Server API JSON), then the proxy tile when it fired.
 */
export function parseFpdemo(c: Capture): Parsed {
  const t = `\n${c.text ?? ''}`;
  const tile = (k: string) => new RegExp(`\\n${k.replace(/ /g, '\\s')}[ \\t]*\\n([^\\n]+)`).exec(t)?.[1]?.trim();
  const vals = Object.fromEntries(FP_GATES.map((k) => [k, tile(k)]));
  if (!vals.Bot) return { verdict: null, signals: [] };
  const signals: string[] = [];
  for (const k of FP_GATES) if (vals[k] && vals[k] !== 'Not detected') signals.push(`${k}: ${vals[k]}`);
  const missing = FP_GATES.filter((k) => !vals[k]);
  for (const k of missing) signals.push(`${k}: not shown`);
  const botType = /bot_type: "(\w+)"/.exec(t)?.[1];
  if (botType) signals.push(`bot_type=${botType}`);
  const vm = /vpn_methods: \{([\s\S]*?)\}/.exec(t)?.[1];
  const methods = vm ? [...vm.matchAll(/(\w+): true/g)].map((x) => x[1]) : [];
  if (methods.length) signals.push(`vpn_methods=${methods.join(',')}`);
  for (const k of FP_INFO) { const v = tile(k); if (v && v !== 'Not detected') signals.push(`(info) ${k}: ${v.slice(0, 140)}`); }
  const suspect = num(/\nSuspect Score[ \t]*\n(\d+)/, t);
  const pass = FP_GATES.every((k) => vals[k] === 'Not detected');
  return { verdict: pass ? 'PASS' : 'FAIL', signals, ...(suspect !== undefined ? { metrics: { suspect_score: suspect } } : {}) };
}

/**
 * iphey.com. PASS: `Your Digital Identity Looks Trustworthy`. Signals: the verdict word when it is
 * not Trustworthy, each `Detected ...` line of the SIGNALS section, and each true flag of the BOT
 * section at the end (`hasCDP`, `hasWebdriver`, ...).
 */
export function parseIphey(c: Capture): Parsed {
  const t = c.text ?? '';
  // Only the three verdict words: while the test runs, the next line is "See what your browser reveals".
  const v = /Your Digital Identity Looks\s*\n?\s*(Trustworthy|Suspicious|Unreliable)\b/.exec(t)?.[1];
  if (!v) return { verdict: null, signals: [] };
  const detected = lines(t).filter((l) => /^Detected /.test(l) && l.length < 120);
  const botSection = /\nBOT\n([\s\S]*?)(?:\n©|$)/.exec(t)?.[1] ?? '';
  const botFlags = [...botSection.matchAll(/(\w+)\ntrue\b/g)].map((x) => `bot:${x[1]}`);
  const signals = [...(v === 'Trustworthy' ? [] : [v]), ...detected, ...botFlags];
  return { verdict: v === 'Trustworthy' ? 'PASS' : 'FAIL', signals: uniq(signals) };
}

/**
 * Cloudflare Turnstile on peet.ws, never clicked (non-interactive widget) or clicked once on its
 * checkbox (managed widget, `clickAfterMs`). PASS: some `cf-turnstile-response` field holds a
 * non-empty token. FAIL is not final: the token may still arrive, so the runner polls to maxMs.
 * Signals: the token lengths seen.
 */
export function parseTurnstile(c: Capture): Parsed {
  const lens = Array.isArray(c.extra) ? (c.extra as number[]) : [];
  const ok = lens.some((n) => n > 0);
  const m = Math.max(0, ...lens);
  return { verdict: ok ? 'PASS' : 'FAIL', signals: ok ? [] : [lens.length ? `no token (lens ${JSON.stringify(lens)})` : 'no Turnstile field'], metrics: { token_len: m } };
}

/**
 * Cloudflare's challenge page in front of scrapingcourse.com. PASS: the FINAL page text reads `You
 * bypassed the Cloudflare challenge` (the site's own English text, whatever the challenge's
 * language). The first response is Cloudflare's challenge with status 403 for every browser,
 * passes included, so the status is never read. FAIL is not final until maxMs.
 * Signals: the title the page is stuck on.
 */
export function parseCfChallenge(c: Capture): Parsed {
  const t = c.text ?? '';
  if (/You bypassed the Cloudflare challenge/i.test(t)) return { verdict: 'PASS', signals: [] };
  const stuck = /Just a moment|security verification|Verify you are human|needs to review|Un instant|Vérification/i.test(`${c.title ?? ''}\n${t}`);
  return { verdict: 'FAIL', signals: [stuck ? `challenge not cleared (title "${c.title ?? ''}")` : `no bypass text (title "${c.title ?? ''}")`] };
}

/** The v1 list, in run order. Order and ids are part of the score's meaning: change them with a note in README. */
export const CHECKS: Check[] = [
  { id: 'sannysoft', label: 'sannysoft', url: 'https://bot.sannysoft.com/', minMs: 8_000, maxMs: 20_000, failIsFinal: true, extract: tableRows, parse: parseSannysoft },
  { id: 'creepjs', label: 'creepjs', url: 'https://abrahamjuliot.github.io/creepjs/', minMs: 25_000, maxMs: 75_000, failIsFinal: true, extract: creepjsFingerprint, parse: parseCreepjs },
  { id: 'browserscan', label: 'browserscan', url: 'https://www.browserscan.net/bot-detection', minMs: 15_000, maxMs: 35_000, failIsFinal: true, parse: parseBrowserscan },
  { id: 'botd', label: 'botd', url: 'https://fingerprintjs.github.io/BotD/main/', minMs: 8_000, maxMs: 25_000, failIsFinal: true, parse: parseBotd },
  { id: 'pixelscan', label: 'pixelscan', url: 'https://pixelscan.net/fingerprint-check', minMs: 25_000, maxMs: 45_000, failIsFinal: true, parse: parsePixelscan },
  { id: 'dabi', label: 'deviceandbrowserinfo', url: 'https://deviceandbrowserinfo.com/are_you_a_bot', minMs: 12_000, maxMs: 30_000, failIsFinal: true, parse: parseDabi },
  { id: 'fpdemo', label: 'fingerprint.com demo', url: 'https://demo.fingerprint.com/playground', minMs: 15_000, maxMs: 35_000, failIsFinal: true, parse: parseFpdemo },
  { id: 'iphey', label: 'iphey', url: 'https://iphey.com/', minMs: 25_000, maxMs: 50_000, failIsFinal: true, parse: parseIphey },
  { id: 'cf_turnstile_ni', label: 'CF Turnstile non-interactive', url: 'https://peet.ws/turnstile-test/non-interactive.html', minMs: 3_000, maxMs: 25_000, failIsFinal: false, extract: turnstileTokenLens, parse: parseTurnstile },
  { id: 'cf_turnstile_managed', label: 'CF Turnstile managed (1 click)', url: 'https://peet.ws/turnstile-test/managed.html', minMs: 3_000, maxMs: 35_000, failIsFinal: false, clickAfterMs: 8_000, extract: turnstileTokenLens, parse: parseTurnstile },
  { id: 'cf_challenge', label: 'CF challenge (scrapingcourse)', url: 'https://www.scrapingcourse.com/cloudflare-challenge', minMs: 3_000, maxMs: 30_000, failIsFinal: false, parse: parseCfChallenge },
];

// ---------- score ----------

export interface Attempt { verdict: Verdict; signals: string[]; metrics?: Record<string, number>; noVerdict?: boolean; error?: string; ms: number; status?: number | null; clicked?: boolean }
export interface CheckResult { id: string; label: string; attempts: Attempt[]; verdict: Verdict }

/** A check passes when any of its tries passed: a flaky first load (one CF 403) is not a fail. */
export function checkVerdict(attempts: Attempt[]): Verdict {
  return attempts.some((a) => a.verdict === 'PASS') ? 'PASS' : 'FAIL';
}

/** passes / checks x 100, rounded to a whole number. A config with no checks scores 0. */
export function score(results: { verdict: Verdict }[]): number {
  if (!results.length) return 0;
  return Math.round((100 * results.filter((r) => r.verdict === 'PASS').length) / results.length);
}
