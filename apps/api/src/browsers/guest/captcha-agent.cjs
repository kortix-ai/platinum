// The in-guest half of CAPTCHA solving (browsers/captcha.ts): finds CAPTCHAs on the browser's pages,
// asks the control plane for a token, and puts the token where the page looks for it. It holds no
// solver key: the control plane solves (the key never enters the guest), bills each success, and
// keeps the caps. The create writes this file and its config beside the launch settings
// (image.ts CAPTCHA_AGENT_FILE, CAPTCHA_CONFIG), both root's, the config 0600; the supervisor runs
// it as root while the config is there, so the per-browser token is out of the browser user's reach.
//
//   node captcha-agent.cjs <config.json>                    auto: watch every page until killed
//   node captcha-agent.cjs <config.json> --once [<json>]    manual: one pass over the open pages,
//                                                           one JSON line on stdout, then exit
//
// The config is {"endpoint","token","mode","wait":{type:ms}}. Mode "manual" never solves by itself:
// the process idles (so the supervisor does not start it again each second), and the control plane
// runs a --once pass for each POST /v1/browsers/:id/captcha/solve.
//
// A warm pool's browser (browsers/warmPool.ts): the fill puts this file in place before the browser
// has an owner, so the supervisor starts it with no config. It then waits for the config, holding no
// token and touching nothing of the browser (no CDP session, no request), and logs IDLE_LINE. A claim
// with CAPTCHA solving writes the config (with a nonce) and moves it into place: the agent reads it at
// once and starts as above, its start line naming that nonce, which the claim waits for.
//
// How it looks, and what a page can see of it:
//   - Its own CDP session on Chromium's DevTools port (127.0.0.1), attached to every page and
//     out-of-process frame (Target.setAutoAttach, never holding a target: waitForDebuggerOnStart
//     false). It never enables the Runtime domain, so nothing changes in what a page measures.
//   - Each frame's DOM is read from an isolated world of its own (Page.createIsolatedWorld): the
//     page's scripts never see the reader, and it runs no code in the page's world.
//   - A token goes into the page's own world once, when there is one to give: the hidden field
//     the widget fills (g-recaptcha-response, cf-turnstile-response) and the callback the site
//     registered (reCAPTCHA's client config, a data-callback). A clearance cookie (Cloudflare's
//     challenge page, AWS WAF) is set with Network.setCookie and the page is loaded again.
//
// The escalation ladder for each CAPTCHA it finds (docs/browsers-captcha.md):
//   (a) the browser's identity alone: many widgets pass without asking anything;
//   (b) a wait for that pass (config.wait[type], measured per type): nothing is solved before it. None for reCAPTCHA
//       v2 and Turnstile (DEFAULT_WAIT: no pass comes before a solve answers), except a Turnstile widget where the
//       click is on (b2): wait.turnstile_click, the window its checkbox gets for a free click first;
//   (b2) where the control plane turned the click on (config.click, captchaClickEnabled, off by default):
//       Cloudflare's challenge page's own checkbox, clicked as a person clicks it once it shows (an
//       interactive challenge shows it 10 to 25 s in and then waits for the click forever: Glassdoor on Dev,
//       2026-12-06); a Turnstile widget's, when it shows within the widget's wait (click-first; the field
//       that had the focus gets it back). A headful browser clicks with its display's pointer (X11 XTest,
//       xdotool: the window system's own input), a headless one with Chromium's input along a human path.
//       Free, as the wait is; at most CLICKS_PER_PAGE clicks a page and CLICK_HOUR an hour, none while a
//       person has the browser (HOLD_FILE);
//   (c) the control plane's solver; IP-bound types only through a proxy of the customer's own
//       (captcha.ts solverExitFor: a managed exit is never given to the solver). A Turnstile or reCAPTCHA v2 solve
//       whose document went away before it answered goes into the same widget on the tab's next document of the
//       host (CARRY_TYPES), and that widget is not solved a second time meanwhile;
//   (d) when the site is rejecting this exit (MOVE_AFTER hard challenges, no wait passed them, on
//       one site within HARD_WINDOW_MS, or a clearance it rejected), once per site: by default
//       ADVICE, a captcha_repeats failure telling the client to start a new browser on another
//       exit. Only where the control plane's automatic exit move is on (captcha.ts moveCaptchaExit,
//       off by default, never for a saved profile's browser) is a managed browser moved to an
//       exit in the same country and timezone; a challenge page is then loaded again from it. A
//       clearance rejected again (or with no move) leaves the site alone for REPEAT_HOLD_MS;
//       widgets keep being solved within the caps.
// Anything that fails leaves the page as it was: the agent never blocks a client and clicks nothing
// but a challenge page's checkbox (b2); a solver that is down or out of balance is reported, and the
// page stays untouched.
//
// Mode "auto" (browsers/auto.ts; config.egress names the browser's egress at start): each top
// document also gets a verdict (VERDICT) once it settles. A page the site blocked (a 403 or 429, an
// AWS WAF challenge, a known block page, an empty page) is reported to the control plane, which
// moves the browser's egress (the datacenter address to the residential exit, or one host back)
// before it answers; the agent then resets Chromium's connections (a connection pooled before the
// change never reaches the new egress: on Dev the next load hung until its timeout) and loads the
// page again. The page after a change that passes is reported once, and the control plane
// remembers the host. A clean page costs one isolated-world read and no control-plane call.
//
// First-page block recovery (browsers/blockRecovery.ts; config.recover, the org's browserBlockRecovery
// grant, never for a saved profile or saved logins, never with mode "auto"'s own egress ladder): each top
// document's main response (status and headers, from Network.responseReceived on the agent's own
// session, bodies never buffered) and its DOM give it a class (classifyBlock), acted on at most once
// per site:
//   - the exit itself refused (DataDome t=bv, an Akamai edge 403): the control plane switches the
//     exit once (a new checked residential session, or the host direct where the org allows it), the
//     old exit's bot-management cookies are dropped and the page loaded again. A whole-browser switch
//     only on the browser's first site: every clearance a site gave the old exit is bound to it;
//   - a challenge a solve can pass (DataDome t=fe, Cloudflare's challenge page): the CAPTCHA ladder's.
//     DataDome has no solve here (and a managed exit is never given to the solver), so its challenge
//     falls through to the one switch; DataDome's device check is given RECOVER_DD_WAIT_MS first;
//   - a 429 right after a solve on the site: Retry-After (at least RETRY_MIN_MS) on the same exit,
//     then the page the solve was for, once; and no second solve there for RATE_HOLD_MS.
// With the exit ladder (config.recover_switches > 1, the org's browserBlockLadder grant) a site that refuses the
// new exit too gets another, up to recover_switches exits, while the switches' own time stays inside
// recover_budget_ms (each ask names its rung and what is left of that time, and the page's result is reported
// before the next ask); a rung that found no exit is followed by the next at once. A PerimeterX block on the
// first request (its press-and-hold frame, on a 403 or on walmart.com's /blocked) is then a switch too.
// With config.recover_px (the org's browserBlockPerimeterX grant), that PerimeterX block is one switch without the ladder
// too: its press-and-hold challenge on a first page (a 403 on the page's own URL, Prod us-east 2026-12-16/17: left so for
// 120 s on exits the site refused), known by its element with its own script, or (with the grant only) its first-party
// page config (blockFacts px, pxConfig).
// With config.recover_cf (the org's browserBlockCloudflare grant), Cloudflare's edge refusing the exit outright (its 403
// with no challenge in it: no cf-mitigated, a bare line such as Glassdoor's 9-byte "Forbidden", or its own "you have been
// blocked" page) is a switch too (cloudflare_block). The page after a switch may then be Cloudflare's challenge: that is
// the CAPTCHA ladder's, not a refusal of the new exit, and the switch's result waits until the challenge is over.
'use strict';

const fs = require('fs');
const { execFile } = require('child_process');

/** What one scan of a frame finds: run in an isolated world of that frame, so it reads the DOM
 *  (and open shadow roots) only. Every CAPTCHA is { type, url, sitekey?, ..., solved }. */
const DETECT = `(() => {
  const out = [], seen = new Set();
  const add = (c) => { const k = c.type + '|' + (c.sitekey || c.captcha_id || c.gt || ''); if (!seen.has(k)) { seen.add(k); out.push(c); } };
  const all = (sel, root, depth) => {
    root = root || document; depth = depth || 0;
    const r = Array.from(root.querySelectorAll(sel));
    if (depth < 4) for (const e of root.querySelectorAll('*')) if (e.shadowRoot) r.push(...all(sel, e.shadowRoot, depth + 1));
    return r;
  };
  const filled = (sel) => all(sel).some((e) => (e.value || '').length > 20);
  const scripts = Array.from(document.scripts);
  const href = location.href, ua = navigator.userAgent;
  // Cloudflare's challenge page ("Just a moment..."), never the bot-management script on a normal page
  // (/cdn-cgi/challenge-platform/scripts/jsd/). By its title (six languages) with its form or its
  // platform script; or, in any language and either layout (the 2025 page has no #challenge-form),
  // by the page's own challenge config (window._cf_chl_opt, an inline script) beside the platform's
  // script, on the status Cloudflare answers the page with: the in-page side of its documented
  // cf-mitigated: challenge header (403; 429 and 503 on older pages).
  const nav = performance.getEntriesByType('navigation')[0];
  const status = nav && typeof nav.responseStatus === 'number' ? nav.responseStatus : 0;
  const cfPlatform = document.querySelector('script[src*="/cdn-cgi/challenge-platform/"]:not([src*="/scripts/jsd/"])');
  const cfOpt = scripts.some((s) => !s.src && /\\b_cf_chl_opt\\s*=/.test(s.textContent || ''));
  const cfChallenge = !!((/^(just a moment|un instant|einen moment|attention required|un momento|один момент)/i.test(document.title)
    && (cfPlatform || document.querySelector('#challenge-form, #challenge-stage, #challenge-error-text')))
    || (cfOpt && cfPlatform && [0, 403, 429, 503].includes(status)));
  if (cfChallenge) add({ type: 'cloudflare_challenge', url: href, user_agent: ua, solved: false });
  // Turnstile: the widget's markup, or its frame (the sitekey is in the frame's path).
  const tsSolved = filled('input[name="cf-turnstile-response"], .cf-turnstile input[name="g-recaptcha-response"]');
  // The challenge page's own widget is the challenge page's: not a Turnstile of its own.
  for (const e of cfChallenge ? [] : all('.cf-turnstile[data-sitekey], [data-sitekey^="0x4"]')) {
    add({ type: 'turnstile', url: href, sitekey: e.getAttribute('data-sitekey'), action: e.getAttribute('data-action') || undefined,
      cdata: e.getAttribute('data-cdata') || undefined, callback: e.getAttribute('data-callback') || undefined, solved: tsSolved });
  }
  for (const f of all('iframe[src*="challenges.cloudflare.com"]')) {
    const m = /\\/(0x[0-9A-Za-z_-]{16,})\\//.exec(f.src || '');
    if (m && !cfChallenge) add({ type: 'turnstile', url: href, sitekey: m[1], solved: tsSolved });
  }
  // reCAPTCHA: v3 is the key api.js renders; an anchor frame with any other key is v2 (invisible
  // when its size says so). Enterprise when it loads from /enterprise.
  let v3 = null;
  for (const s of scripts) { const m = /recaptcha\\/(api|enterprise)\\.js\\?(?:[^#]*&)?render=([\\w-]{20,})/.exec(s.src || ''); if (m) v3 = { key: m[2], enterprise: m[1] === 'enterprise' }; }
  const rcSolved = filled('textarea[name="g-recaptcha-response"]');
  const v2keys = new Set();
  for (const f of all('iframe[src*="/recaptcha/api2/anchor"], iframe[src*="/recaptcha/enterprise/anchor"]')) {
    let u; try { u = new URL(f.src); } catch (e) { continue; }
    const k = u.searchParams.get('k');
    if (!k || (v3 && k === v3.key)) continue;
    v2keys.add(k);
    const box = f.getBoundingClientRect();
    add({ type: 'recaptcha_v2', url: href, sitekey: k, invisible: u.searchParams.get('size') === 'invisible',
      enterprise: u.pathname.includes('/enterprise/'), s: u.searchParams.get('s') || undefined, visible: box.width > 0 && box.height > 0, solved: rcSolved });
  }
  for (const e of all('.g-recaptcha[data-sitekey]')) {
    const k = e.getAttribute('data-sitekey');
    if (!v2keys.has(k) && !(v3 && k === v3.key)) add({ type: 'recaptcha_v2', url: href, sitekey: k, invisible: e.getAttribute('data-size') === 'invisible',
      action: e.getAttribute('data-action') || undefined, callback: e.getAttribute('data-callback') || undefined, solved: rcSolved });
  }
  if (v3) add({ type: 'recaptcha_v3', url: href, sitekey: v3.key, enterprise: v3.enterprise, solved: false });
  // AWS WAF's CAPTCHA page: gokuProps (key, iv, context) in an inline script, the captcha script's URL.
  const goku = scripts.map((s) => /gokuProps\\s*=\\s*(\\{[\\s\\S]*?\\})\\s*;?\\s*(?:\\n|$)/.exec(s.textContent || '')).find(Boolean);
  const awsJs = scripts.map((s) => s.src || '').find((s) => /\\.awswaf\\.com\\/.*\\/(captcha|challenge)\\.js/.test(s));
  if (goku || (awsJs && document.querySelector('#captcha-container, awswaf-captcha, #amzn-captcha-verify-button'))) {
    let p = {}; try { p = goku ? JSON.parse(goku[1]) : {}; } catch (e) { /* the page's own syntax */ }
    add({ type: 'aws_waf', url: href, aws_key: p.key, aws_iv: p.iv, aws_context: p.context,
      aws_challenge_js: scripts.map((s) => s.src || '').find((s) => /awswaf\\.com\\/.*\\/challenge\\.js/.test(s)) || undefined,
      aws_captcha_js: awsJs, user_agent: ua, solved: false });
  }
  // GeeTest: v3 asks get.php with gt and challenge (a script), v4 loads with its captcha_id.
  for (const s of scripts) {
    let u; try { u = new URL(s.src); } catch (e) { continue; }
    if (/(^|\\.)geetest\\.com$/.test(u.hostname) && u.searchParams.get('gt') && u.searchParams.get('challenge')) {
      add({ type: 'geetest', version: 3, url: href, gt: u.searchParams.get('gt'), challenge: u.searchParams.get('challenge'),
        solved: filled('input[name="geetest_validate"]') });
    }
    if (/(^|\\.)geetest\\.com$/.test(u.hostname) && u.searchParams.get('captcha_id')) {
      add({ type: 'geetest', version: 4, url: href, captcha_id: u.searchParams.get('captcha_id'),
        solved: filled('input[name="pass_token"]') });
    }
  }
  return out;
})()`;

/**
 * The verdict on a top document, read in an isolated world once it settles: { url, status, ready,
 * signal, challenge }. `signal` is a block an egress change may get past (auto.ts BLOCK_SIGNALS), null
 * for a page that loaded; `challenge` marks a CAPTCHA page, which is the CAPTCHA ladder's. Each signal
 * is the main document's HTTP status and URL, its title, and a bot manager's own markers where that
 * bot manager puts them (its script or iframe by host and path, its element ids). Never text anywhere
 * in the page: a forum post quoting a block message is not a block, nor is a bare 403 (a sign-in wall).
 * A page is empty only when its body holds no element at all, so content in a shadow root counts.
 * The markers are the ones the site matrix measured (USAGE-GUIDE 2026-12-05, Dev calibration).
 */
const VERDICT = `(() => {
  const nav = performance.getEntriesByType('navigation')[0];
  const status = nav && typeof nav.responseStatus === 'number' ? nav.responseStatus : 0;
  const href = location.href, title = (document.title || '').trim().toLowerCase();
  const out = { url: href, status, ready: document.readyState, signal: null, challenge: false };
  let u; try { u = new URL(href); } catch (e) { return out; }
  if (!/^https?:$/.test(u.protocol) || !/html/.test(document.contentType || '')) return out;
  const q = (sel) => { try { return document.querySelector(sel); } catch (e) { return null; } };
  const srcs = (sel) => Array.from(document.querySelectorAll(sel)).map((e) => { try { return new URL(e.getAttribute('src') || '', href); } catch (x) { return null; } }).filter(Boolean);
  const scripts = srcs('script[src]'), frames = srcs('iframe[src]');
  const from = (list, host, path) => list.some((x) => host.test(x.hostname) && (!path || path.test(x.pathname)));
  out.signal = (() => {
    // Cloudflare's challenge page, either layout (DETECT says how it is told apart).
    const cfPlatform = from(scripts, /./, /^\\/cdn-cgi\\/challenge-platform\\/(?!scripts\\/jsd\\/)/);
    const cfOpt = Array.from(document.scripts).some((s) => !s.src && /\\b_cf_chl_opt\\s*=/.test(s.textContent || ''));
    if ((/^(just a moment|attention required|un instant|einen moment|un momento)/.test(title) && (cfPlatform || q('#challenge-form, #challenge-stage, #challenge-error-text')))
      || (cfOpt && cfPlatform && [0, 403, 429, 503].includes(status))) { out.challenge = true; return null; }
    if (title === 'reddit - prove your humanity') { out.challenge = true; return null; }
    // Each block needs the bot manager's response (the status, or the URL it answers on) and its own
    // script or frame together: an element id alone (a docs heading "PX Captcha" gets id="px-captcha")
    // is never a block.
    const small = (document.body ? Array.from(document.body.children).filter((e) => !/^(SCRIPT|STYLE|NOSCRIPT|LINK|META)$/.test(e.tagName)).length : 0) <= 6;
    if (q('#cf-error-details, .cf-error-details') && status === 403) return 'cloudflare_block';
    if (from(frames, /(^|\\.)captcha-delivery\\.com$/) && status >= 400) return 'datadome';
    // walmart.com answers its block with 200 on /blocked (Dev, 2026-12-05); elsewhere PerimeterX answers 403.
    if (q('#px-captcha') && (status === 403 || u.pathname === '/blocked')
      && (from(scripts.concat(frames), /(^|\\.)(px-cloud\\.net|px-cdn\\.net|perimeterx\\.net|pxchk\\.net)$/) || from(scripts, /./, /^\\/(px\\/)?PX[A-Za-z0-9]+\\//))) return 'perimeterx';
    if (status === 403 && title === 'access denied' && (q('h1') || {}).textContent === 'Access Denied' && small && /errors\\.edgesuite\\.net/.test((document.body && document.body.textContent) || '')) return 'akamai';
    if (/(^|\\.)google\\.[a-z.]+$/.test(u.hostname) && u.pathname.startsWith('/sorry/')) return 'google_sorry';
    if (/(^|\\.)amazon\\.[a-z.]+$/.test(u.hostname) && (q('form[action*="validateCaptcha"]') || /^\\/errors\\/validatecaptcha/i.test(u.pathname))) return 'amazon_captcha';
    // Imperva's script rides every page of a site it protects; its block is the page that is only its frame.
    if (from(frames, /./, /\\/_Incapsula_Resource/) && small) return 'imperva';
    if (from(scripts, /(^|\\.)awswaf\\.com$/, /challenge(\\.compact)?\\.js$/) && (status === 202 || u.searchParams.has('chal_t'))) return 'aws_waf_challenge';
    // A store that answers the datacenter's country, not the browser's (bestbuy.com from Paris), by its title.
    if (/select your (country|region)|choose (a|your) (country|region)/.test(title)) return 'geo_wall';
    const body = document.body;
    const tags = body ? Array.from(body.children).filter((e) => !/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|LINK|META)$/.test(e.tagName)) : [];
    if (document.readyState === 'complete' && (!body || (!tags.length && !(body.textContent || '').trim()))) return 'empty';
    return null;
  })();
  return out;
})()`;

// ── first-page block recovery ──

/** What a top document's DOM says of a block, read in an isolated world (stringified: no closure).
 *  DataDome's block page carries its parameters in an inline `var dd={...}`: `rt` (c: a CAPTCHA,
 *  i: the device check) and `t` (fe: a challenge to pass, bv: the visitor is banned). */
function blockFacts() {
  const nav = performance.getEntriesByType('navigation')[0];
  const out = { url: location.href, status: nav && typeof nav.responseStatus === 'number' ? nav.responseStatus : 0,
    ready: document.readyState, title: (document.title || '').trim().slice(0, 200), text: '', dd: null };
  if (!/^https?:$/.test(location.protocol)) return out;
  for (const s of Array.from(document.scripts)) {
    if (s.src) continue;
    const m = /var dd\s*=\s*\{([^}]{0,4000})\}/.exec(s.textContent || '');
    if (!m) continue;
    const field = (k) => { const x = new RegExp(`['"]${k}['"]\\s*:\\s*['"]([\\w-]{1,16})['"]`).exec(m[1]); return x ? x[1] : null; };
    // The host its CAPTCHA and device check are served from (geo.captcha-delivery.com, or a site's own): the slide rung
    // drags only in a frame on it.
    const host = /['"]host['"]\s*:\s*['"]([a-z0-9.-]{1,253}(?::\d{1,5})?)['"]/i.exec(m[1]);
    out.dd = { rt: field('rt'), t: field('t'), host: host ? host[1].toLowerCase() : null };
    break;
  }
  if (document.body) out.text = (document.body.innerText || document.body.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  // PerimeterX's block page: its press-and-hold element and its own script or frame together (an element id alone,
  // a docs heading "PX Captcha", is never a block). `px`: a script or frame from its hosts or under /PX<app id>/.
  // `pxConfig` (counted only where the org has browserBlockPerimeterX, recoverPage): where the site serves PerimeterX
  // first-party, the page's own config in an inline script (the app id, PX and 4-16 letters or digits, beside where its
  // client or captcha script comes from). That config is in the page as served, so it is there at the first look; the
  // captcha script the page then adds from the site's host (/<app id>/captcha/) may load late or never, and the
  // third-party client after it (Prod us-east, 2026-12-16: a 403 whose frame never drew in 120 s). A page without the
  // element costs one lookup.
  out.px = false;
  out.pxConfig = false;
  try {
    if (document.querySelector('#px-captcha')) {
      out.px = Array.from(document.querySelectorAll('script[src], iframe[src]')).some((e) => {
        try { const u = new URL(e.getAttribute('src') || '', location.href); return /(^|\.)(px-cloud\.net|px-cdn\.net|perimeterx\.net|pxchk\.net)$/.test(u.hostname) || /^\/(px\/)?PX[A-Za-z0-9]+\//.test(u.pathname); } catch (e) { return false; }
      });
      out.pxConfig = Array.from(document.scripts).some((s) => {
        const t = s.src ? '' : (s.textContent || '').slice(0, 20000);
        return /\b_pxAppId\s*=\s*['"]PX[A-Za-z0-9]{4,16}['"]/.test(t) && /\b(_pxJsClientSrc|_pxHostUrl|pxCaptchaSrc)\s*=/.test(t);
      });
    }
  } catch (e) { /* a document without selectors: no PerimeterX page */ }
  return out;
}
const BLOCK_FACTS = `(${blockFacts.toString()})()`;

/** Retry-After as ms from now (seconds, or an HTTP date), or null. */
function retryAfterMs(v, now = Date.now()) {
  if (v === undefined || v === null || v === '') return null;
  const s = String(v).trim();
  if (/^\d{1,9}$/.test(s)) return Number(s) * 1000;
  const at = Date.parse(s);
  return Number.isFinite(at) ? Math.max(0, at - now) : null;
}

/**
 * The class of a top document's block, or null for a page that was not blocked (as far as these
 * vendors say). `doc`: its main response as the agent saw it ({ status, headers } with lower-case
 * names), null when the agent did not see it; `facts`: what its DOM says (blockFacts, `dd` merged
 * with DataDome's frame as it is now: { frame, t }). Each class is the vendor's own response, never a
 * phrase in a page alone:
 *   DataDome: status >= 400 with its header (x-datadome, server DataDome) or its page parameters.
 *     t=bv: banned visitor, the exit is refused ('switch'). t=fe or its CAPTCHA frame: a challenge
 *     ('solver'). rt=i or its interstitial frame: the device check, which may clear ('wait').
 *   Akamai: a 403 from the edge (server AkamaiGHost) whose page says Access Denied or Something went
 *     wrong (eBay's) ('switch').
 *   Cloudflare: cf-mitigated: challenge, on every challenge page Cloudflare serves ('solver').
 *   429: rate limited; Retry-After as ms ('retry').
 *   PerimeterX, only with `opts.px` (the exit ladder, or browserBlockPerimeterX): its block page (facts.px) on a 403, or on /blocked whatever
 *     the status (walmart.com redirects the refused request there and answers 200) ('switch').
 *   Cloudflare's edge refusing the exit, only with `opts.cf` (browserBlockCloudflare): a 403 from Cloudflare (server
 *     cloudflare) with no cf-mitigated (every challenge page carries it), whose page is a bare line (no title, at most
 *     CF_BARE_TEXT characters: Glassdoor's is "Forbidden", 9 bytes) or Cloudflare's own block page ('switch').
 * Returns { signal, action, t?, retryAfterMs? }.
 */
function classifyBlock(doc, facts, opts) {
  const f = facts || {};
  const h = (doc && doc.headers) || {};
  const status = (doc && doc.status) || f.status || 0;
  const server = String(h.server || '').toLowerCase();
  const dd = f.dd || null;
  if (status >= 400 && (h['x-datadome'] || server === 'datadome' || (dd && (dd.rt || dd.frame)))) {
    const t = (dd && dd.t) || null;
    if (t === 'bv') return { signal: 'datadome_banned', action: 'switch', t };
    if (t === 'fe' || (dd && (dd.frame === 'captcha' || dd.rt === 'c'))) return { signal: 'datadome_challenge', action: 'solver', t };
    if (dd && (dd.rt === 'i' || dd.frame === 'interstitial')) return { signal: 'datadome_interstitial', action: 'wait', t };
    // DataDome's answer with no challenge in it: nothing on the page can pass it.
    return { signal: 'datadome_banned', action: 'switch', t };
  }
  if (status === 403 && server.includes('akamaighost') && /\b(access denied|something went wrong)\b/i.test(`${f.title || ''} ${f.text || ''}`)) {
    return { signal: 'akamai_edge', action: 'switch' };
  }
  if (opts && opts.px && f.px) {
    let path = ''; try { path = new URL(f.url || '').pathname; } catch (e) { path = ''; }
    if (status === 403 || /^\/blocked\/?$/.test(path)) return { signal: 'perimeterx_block', action: 'switch' };
  }
  if (opts && opts.cf && status === 403 && /^cloudflare\b/.test(server) && !h['cf-mitigated']) {
    const title = String(f.title || '').trim(), text = String(f.text || '').trim();
    const bare = !title && text.length <= CF_BARE_TEXT;
    const page = /^attention required! \| cloudflare$/i.test(title) && /you have been blocked/i.test(text);
    if (bare || page) return { signal: 'cloudflare_block', action: 'switch' };
  }
  if (String(h['cf-mitigated'] || '').toLowerCase() === 'challenge') return { signal: 'cloudflare_challenge', action: 'solver' };
  if (status === 429) return { signal: 'rate_limited', action: 'retry', retryAfterMs: retryAfterMs(h['retry-after']) };
  return null;
}

/** Cloudflare's bare refusal, at most this long (its text): "Forbidden", "Access denied", "error code: 1020". A site's own
 *  403 page behind Cloudflare (a sign-in wall) has a title or more to say. */
const CF_BARE_TEXT = 64;

/** The response headers a class reads, lower-cased (HTTP/1.1 names come in any case). */
const BLOCK_HEADERS = new Set(['server', 'x-datadome', 'cf-mitigated', 'retry-after']);
function blockHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) { const n = k.toLowerCase(); if (BLOCK_HEADERS.has(n)) out[n] = String(v).slice(0, 200); }
  return out;
}

/** DataDome's frame in a page as it is now ({ frame: 'captcha' | 'interstitial' | ..., t }), or null.
 *  Its iframe's src attribute keeps the first URL (the device check) after the frame moved on to
 *  the CAPTCHA, so the frame's own target says where it is. */
async function dataDomeFrame(c, pageTargetId) {
  const r = await c.send('Target.getTargets', {}).catch(() => null);
  for (const t of (r && r.targetInfos) || []) {
    if (t.type !== 'iframe' || t.parentFrameId !== pageTargetId) continue;
    let u; try { u = new URL(t.url); } catch (e) { continue; }
    if (/(^|\.)captcha-delivery\.com$/.test(u.hostname)) return { frame: u.pathname.split('/')[1] || '', t: u.searchParams.get('t') || null };
  }
  return null;
}

async function readFacts(c, sessionId) {
  try {
    const tree = await c.send('Page.getFrameTree', {}, sessionId);
    const w = await c.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: WORLD, grantUniveralAccess: false }, sessionId);
    const r = await c.send('Runtime.evaluate', { expression: BLOCK_FACTS, contextId: w.executionContextId, returnByValue: true, silent: true }, sessionId);
    return (r.result && r.result.value) || null;
  } catch { return null; }
}

// ── injection, run once in the page's own world on the frame's document (this) ──

/** reCAPTCHA v2: every response field, then each callback its client config holds for the key
 *  (grecaptcha.render's, or data-callback's by name). Returns how many callbacks ran. */
function injectRecaptcha(token, sitekey, host) {
  const doc = this, w = doc.defaultView;
  const FIELD = 'textarea[name="g-recaptcha-response"], textarea[id^="g-recaptcha-response"]';
  let fields = Array.from(doc.querySelectorAll(FIELD));
  let box = null;
  // A carried token (`host`) goes only into a document of the exact host it was solved for (read in the page, as it is
  // written), and only into its own widget's field: the widget's container (data-sitekey), else the one around the anchor
  // frame that names its sitekey. Never over a token that field already holds (the widget passed meanwhile: its own
  // token stands, its callback ran): -2. Another widget's token is that widget's. A field it cannot tell apart while
  // another widget's field holds a token: -3, nothing written.
  if (host) {
    if (doc.location.hostname !== host) return -1;
    box = Array.from(doc.querySelectorAll('.g-recaptcha[data-sitekey]')).find((e) => e.getAttribute('data-sitekey') === sitekey) || null;
    let scope = box;
    if (!scope) {
      const anchor = Array.from(doc.querySelectorAll('iframe[src*="/recaptcha/"]')).find((f) => (f.getAttribute('src') || '').includes('k=' + sitekey));
      for (let p = anchor && anchor.parentElement, i = 0; p && i < 4 && !scope; p = p.parentElement, i++) if (p.querySelector(FIELD)) scope = p;
    }
    const filled = (list) => list.some((t) => (t.value || '').length > 20);
    // Its own field: the one in its container. A container whose field the page put elsewhere: the document's fields.
    const ownFields = scope ? Array.from(scope.querySelectorAll(FIELD)) : [];
    if (ownFields.length) {
      fields = ownFields;
      if (filled(fields)) return -2;
    } else if (filled(fields)) return fields.length > 1 ? -3 : -2;
  }
  for (const t of fields) { t.value = token; t.textContent = token; }
  let called = 0;
  const seen = new Set();
  const visit = (o, depth, key) => {
    if (!o || typeof o !== 'object' || depth > 5 || seen.has(o)) return;
    seen.add(o);
    const k = o.sitekey || key;
    for (const name of Object.keys(o)) {
      const v = o[name];
      if (name === 'callback' && (!sitekey || !k || k === sitekey)) {
        const f = typeof v === 'function' ? v : typeof v === 'string' ? w[v] : null;
        if (typeof f === 'function') { try { f(token); called++; } catch (e) { /* the site's own */ } }
      } else visit(v, depth + 1, k);
    }
  };
  const cfg = w.___grecaptcha_cfg;
  if (cfg && cfg.clients) for (const c of Object.values(cfg.clients)) visit(c, 0, null);
  if (!called) {
    for (const e of box ? [box].filter((x) => x.getAttribute('data-callback')) : doc.querySelectorAll('.g-recaptcha[data-callback]')) {
      const f = w[e.getAttribute('data-callback')];
      if (typeof f === 'function') { try { f(token); called++; } catch (e2) { /* the site's own */ } }
    }
  }
  return called;
}

/** Turnstile: the response fields (one is made in the widget when it has none yet), then the
 *  data-callback it names. Returns { fields, called }. A carried token (`host`): see injectRecaptcha; the widget is its
 *  container with the sitekey (`sitekey`), and only its field and its callback are written to and run. */
function injectTurnstile(token, callback, host, sitekey) {
  const doc = this, w = doc.defaultView;
  const FIELD = 'input[name="cf-turnstile-response"], .cf-turnstile input[name="g-recaptcha-response"]';
  let fields = Array.from(doc.querySelectorAll(FIELD));
  let own = null;
  if (host) {
    if (doc.location.hostname !== host) return { refused: 'host' };
    own = Array.from(doc.querySelectorAll('[data-sitekey]')).find((e) => e.getAttribute('data-sitekey') === sitekey) || null;
    const filled = (list) => list.some((i) => (i.value || '').length > 20);
    // Its own field: the one in its container. A container whose field the page put elsewhere: the document's fields.
    const ownFields = own ? Array.from(own.querySelectorAll('input[name="cf-turnstile-response"], input[name="g-recaptcha-response"]')) : [];
    if (ownFields.length) {
      fields = ownFields;
      if (filled(fields)) return { refused: 'solved' };
    } else if (filled(fields)) return { refused: fields.length > 1 ? 'unclear' : 'solved' };
  }
  const box = own || doc.querySelector('.cf-turnstile');
  if (!fields.length && box) {
    const i = doc.createElement('input');
    i.type = 'hidden'; i.name = 'cf-turnstile-response';
    box.appendChild(i); fields.push(i);
  }
  for (const i of fields) { i.value = token; i.dispatchEvent(new Event('change', { bubbles: true })); }
  let called = 0;
  const names = new Set([callback, ...(own ? [own] : Array.from(doc.querySelectorAll('.cf-turnstile[data-callback]'))).map((e) => e.getAttribute('data-callback'))].filter(Boolean));
  for (const name of names) {
    const f = w[name];
    if (typeof f === 'function') { try { f(token); called++; } catch (e) { /* the site's own */ } }
  }
  return { fields: fields.length, called };
}

/** GeeTest v3: the three fields its form posts (made when missing, in the widget's form). */
function injectGeetest3(sol) {
  const doc = this;
  const form = (doc.querySelector('.geetest_holder, .geetest_radar, #captcha, #embed-captcha') || doc.body).closest('form') || doc.querySelector('form');
  let n = 0;
  for (const [name, v] of [['geetest_challenge', sol.challenge], ['geetest_validate', sol.validate], ['geetest_seccode', sol.seccode]]) {
    let i = doc.querySelector(`input[name="${name}"]`);
    if (!i && form) { i = doc.createElement('input'); i.type = 'hidden'; i.name = name; form.appendChild(i); }
    if (i) { i.value = v; n++; }
  }
  return n;
}

/** GeeTest v4: the four values a v4 form or verify call carries. */
function injectGeetest4(sol) {
  const doc = this;
  const form = doc.querySelector('form');
  let n = 0;
  for (const name of ['captcha_id', 'lot_number', 'pass_token', 'gen_time', 'captcha_output']) {
    let i = doc.querySelector(`input[name="${name}"]`);
    if (!i && form) { i = doc.createElement('input'); i.type = 'hidden'; i.name = name; form.appendChild(i); }
    if (i && sol[name] !== undefined) { i.value = String(sol[name]); n++; }
  }
  return n;
}

// ── CDP ────────────────────────────────────────────────────────────────────

/** A CDP connection: send(method, params, sessionId) → result (rejects on an error), on(fn) for events. */
function connect(url, WS) {
  const Socket = WS || globalThis.WebSocket;
  return new Promise((resolve, reject) => {
    const ws = new Socket(url);
    let id = 0;
    const pending = new Map(), listeners = new Set();
    const c = {
      closed: false,
      send(method, params, sessionId, timeoutMs = 10_000) {
        if (c.closed) return Promise.reject(new Error('the CDP connection closed'));
        const i = ++id;
        return new Promise((res, rej) => {
          const t = setTimeout(() => { pending.delete(i); rej(new Error(`${method} timed out`)); }, timeoutMs);
          pending.set(i, { res: (v) => { clearTimeout(t); res(v); }, rej: (e) => { clearTimeout(t); rej(e); } });
          ws.send(JSON.stringify({ id: i, method, params: params || {}, ...(sessionId ? { sessionId } : {}) }));
        });
      },
      on(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      close() { try { ws.close(); } catch { /* gone */ } },
    };
    ws.onopen = () => resolve(c);
    ws.onerror = (e) => { if (!c.opened) reject(new Error(`CDP: ${e && e.message || 'connection failed'}`)); };
    ws.onclose = () => {
      c.closed = true;
      for (const p of pending.values()) p.rej(new Error('the CDP connection closed'));
      pending.clear();
      for (const fn of listeners) { try { fn({ method: '__closed' }); } catch { /* listener's own */ } }
    };
    ws.onmessage = (m) => {
      let msg; try { msg = JSON.parse(typeof m.data === 'string' ? m.data : m.data.toString()); } catch { return; }
      if (msg.id) {
        const p = pending.get(msg.id); if (!p) return;
        pending.delete(msg.id);
        if (msg.error) p.rej(new Error(msg.error.message || 'CDP error')); else p.res(msg.result || {});
        return;
      }
      for (const fn of listeners) { try { fn(msg); } catch { /* listener's own */ } }
    };
  });
}

const WORLD = '__pt_captcha__';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hostOf = (u) => { try { return new URL(u).hostname; } catch { return ''; } };
/** The registrable part of a host, as the caps and the repeat rule count sites (last two labels). */
const siteOf = (u) => hostOf(u).split('.').slice(-2).join('.');

/** Every CAPTCHA on one target's frames: [{ frameId, ...captcha }]. */
async function scanTarget(c, sessionId) {
  const tree = await c.send('Page.getFrameTree', {}, sessionId).catch(() => null);
  if (!tree) return [];
  const frames = [];
  const walk = (t) => { if (!t) return; frames.push(t.frame); (t.childFrames || []).forEach(walk); };
  walk(tree.frameTree);
  const found = [];
  await Promise.all(frames.map(async (f) => {
    if (!/^https?:/.test(f.url || '')) return;
    // A provider's own widget frame holds no CAPTCHA of its own to report: its host page does.
    if (/^https:\/\/((www\.)?(google\.com|recaptcha\.net)\/recaptcha\/(api2|enterprise)\/(anchor|bframe|webworker)|challenges\.cloudflare\.com\/)/.test(f.url)) return;
    try {
      const w = await c.send('Page.createIsolatedWorld', { frameId: f.id, worldName: WORLD, grantUniveralAccess: false }, sessionId);
      const r = await c.send('Runtime.evaluate', { expression: DETECT, contextId: w.executionContextId, returnByValue: true, silent: true }, sessionId);
      for (const x of (r.result && r.result.value) || []) found.push({ frameId: f.id, loaderId: f.loaderId, ...x });
    } catch { /* a frame that went away */ }
  }));
  return found;
}

/** Whether the frame a CAPTCHA was found in still holds the document it was found in (the
 *  frame's loader changes with each navigation): a token for a document that is gone is dropped. */
async function sameDocument(c, sessionId, cap) {
  if (!cap.loaderId) return true;
  const tree = await c.send('Page.getFrameTree', {}, sessionId).catch(() => null);
  if (!tree) return false;
  const find = (t) => !t ? null : t.frame.id === cap.frameId ? t.frame : (t.childFrames || []).map(find).find(Boolean) || null;
  const f = find(tree.frameTree);
  return !!f && f.loaderId === cap.loaderId;
}

/** A frame's document now ({ loaderId, url }), or null when the frame is gone. */
async function frameNow(c, sessionId, frameId) {
  const tree = await c.send('Page.getFrameTree', {}, sessionId).catch(() => null);
  if (!tree) return null;
  const find = (t) => !t ? null : t.frame.id === frameId ? t.frame : (t.childFrames || []).map(find).find(Boolean) || null;
  const f = find(tree.frameTree);
  return f ? { loaderId: f.loaderId || null, url: f.url || '' } : null;
}

/** Whether a widget can take its token now (READY). */
async function takesToken(c, sessionId, cap) {
  return !READY[cap.type] || await inFrame(c, sessionId, cap.frameId, READY[cap.type]) === true;
}

/** A CAPTCHA being worked on: the tab, its frame, its type and key. */
const capKey = (sessionId, cap) => `${sessionId}|${cap.frameId}|${cap.type}|${cap.sitekey || cap.captcha_id || cap.gt || ''}`;

/** A widget as its token is bound to it (CARRY_TYPES): the tab, the exact host of the document it is in (a token is
 *  bound to it; another host's widget is another widget, never held for this one's solve), the type, the sitekey and
 *  what the widget names for the solve, never its document or frame. Turnstile's action and cdata are read with its
 *  widget every time, and its token carries them. reCAPTCHA v2's data-action is read only until its anchor frame draws
 *  (the same widget is found with it and then without it: Google's demo page, Dev 2026-12-07), so its key is the
 *  sitekey and data-s. Null for any other type. */
function carryKey(sessionId, cap) {
  if (!CARRY_TYPES.has(cap.type)) return null;
  const named = cap.type === 'turnstile' ? [cap.action || '', cap.cdata || ''] : [cap.s || ''];
  return [sessionId, hostOf(cap.url), cap.type, cap.sitekey || '', ...named].join('|');
}

/** The top document's verdict (VERDICT), or null when it cannot be read (a page going away). */
async function readVerdict(c, sessionId) {
  try {
    const tree = await c.send('Page.getFrameTree', {}, sessionId);
    const w = await c.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: WORLD, grantUniveralAccess: false }, sessionId);
    const r = await c.send('Runtime.evaluate', { expression: VERDICT, contextId: w.executionContextId, returnByValue: true, silent: true }, sessionId);
    return (r.result && r.result.value) || null;
  } catch { return null; }
}

/**
 * Bot-management cookies: the token a site's anti-bot layer gave the old address (PerimeterX,
 * DataDome, Akamai Bot Manager, AWS WAF, Imperva, Cloudflare). Dropped with the old egress, so the
 * page from the new one is judged afresh rather than by a token minted for an address the site
 * blocked. None of them is a sign-in. (On Dev, walmart.com loaded after a move once the page its
 * block page names was loaded instead of the block page, retryUrl; the drop is a precaution.)
 */
const ANTI_BOT_COOKIE = /^(_px\w*|pxcts|_pxff_\w+|datadome|_abck|bm_\w+|ak_bmsc|aws-waf-token|incap_ses_\w+|visid_incap_\w+|nlbi_\w+|reese84|__cf_bm|cf_clearance)$/;

/** Deletes the blocked page's bot-management cookies (those Chromium would send to `url`). Returns how many. */
async function dropAntiBotCookies(c, sessionId, url) {
  const r = await c.send('Network.getCookies', { urls: [url] }, sessionId).catch(() => null);
  const gone = ((r && r.cookies) || []).filter((k) => ANTI_BOT_COOKIE.test(k.name));
  for (const k of gone) await c.send('Network.deleteCookies', { name: k.name, domain: k.domain, path: k.path }, sessionId).catch(() => {});
  return gone.length;
}

/**
 * Where to load again after an egress change: the page a block page names as the one it stands in
 * for, else null (the page itself is loaded again). Google's /sorry/ carries it in `continue`;
 * PerimeterX's /blocked in `url`, as a path in base64 (walmart.com/blocked?url=L3NlYXJjaD9x...): a
 * reload of the block page itself stays blocked. Only a page on the same host is taken.
 */
function retryUrl(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  for (const key of ['continue', 'url']) {
    const raw = u.searchParams.get(key);
    if (!raw) continue;
    // As given (an absolute URL, or a path), else a path in base64.
    for (const cand of [/^(https?:\/\/|\/)/i.test(raw) ? raw : null, b64(raw)]) {
      if (!cand) continue;
      let t;
      try { t = new URL(cand, u.origin); } catch { continue; }
      if (t.protocol === 'https:' || t.protocol === 'http:') { if (t.hostname === u.hostname && t.href !== u.href) return t.href; }
    }
  }
  return null;
}
const b64 = (s) => {
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(s)) return null;
  try { const d = Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'); return /^\/[\x20-\x7e]*$/.test(d) ? d : null; } catch { return null; }
};

/** An expression's value in an isolated world of one frame, or null when it cannot be read. */
async function inFrame(c, sessionId, frameId, expression) {
  try {
    const w = await c.send('Page.createIsolatedWorld', { frameId, worldName: WORLD, grantUniveralAccess: false }, sessionId);
    const r = await c.send('Runtime.evaluate', { expression, contextId: w.executionContextId, returnByValue: true, silent: true }, sessionId);
    return r && r.result ? r.result.value : null;
  } catch { return null; }
}

/** Runs fn(...args) in the page's own world with `this` = the frame's document. */
async function inMainWorld(c, sessionId, frameId, fn, args) {
  const w = await c.send('Page.createIsolatedWorld', { frameId, worldName: WORLD, grantUniveralAccess: false }, sessionId);
  const doc = await c.send('Runtime.evaluate', { expression: 'document', contextId: w.executionContextId }, sessionId);
  const node = await c.send('DOM.describeNode', { objectId: doc.result.objectId }, sessionId);
  const main = await c.send('DOM.resolveNode', { backendNodeId: node.node.backendNodeId }, sessionId);
  const r = await c.send('Runtime.callFunctionOn', { objectId: main.object.objectId, functionDeclaration: String(fn),
    arguments: args.map((value) => ({ value })), returnByValue: true, silent: true }, sessionId);
  return r.result && r.result.value;
}

/** Puts a solution where the page reads it. Returns what was done, for the event. `host` (a carried token's): the
 *  document must be of that exact host when it is written, else nothing is written ({ refused: 'host' }), and the
 *  widget's own field must not hold a token already ({ refused: 'solved' }: it passed meanwhile, by a click or by itself;
 *  { refused: 'unclear' }: its field cannot be told from another widget's that holds one). */
async function inject(c, sessionId, cap, solution, host = null) {
  switch (cap.type) {
    case 'recaptcha_v2': case 'recaptcha_v3': {
      const callbacks = await inMainWorld(c, sessionId, cap.frameId, injectRecaptcha, [solution.token, cap.sitekey, host]);
      return callbacks === -1 ? { refused: 'host' } : callbacks === -2 ? { refused: 'solved' } : callbacks === -3 ? { refused: 'unclear' } : { callbacks };
    }
    case 'turnstile':
      return inMainWorld(c, sessionId, cap.frameId, injectTurnstile, [solution.token, cap.callback || null, host, cap.sitekey || null]);
    case 'geetest':
      return { fields: await inMainWorld(c, sessionId, cap.frameId, cap.version === 4 ? injectGeetest4 : injectGeetest3, [solution]) };
    case 'cloudflare_challenge': case 'aws_waf': {
      const host = hostOf(cap.url);
      for (const k of solution.cookies || []) {
        await c.send('Network.setCookie', { name: k.name, value: k.value, domain: k.domain || host, path: k.path || '/',
          secure: true, httpOnly: !!k.httpOnly, sameSite: k.sameSite || 'Lax', ...(k.expires ? { expires: k.expires } : {}) }, sessionId);
      }
      await c.send('Page.reload', { ignoreCache: false }, sessionId).catch(() => {});
      return { cookies: (solution.cookies || []).length, reloaded: true };
    }
    default: return null;
  }
}


// ── the click rung: Cloudflare's challenge page asks for a click on its own checkbox ──

/** Whether the top document is not a challenge page, as read now: true or false from a read that worked, null
 *  when the read failed (a document between two states, a frame going away: neither gone nor there). */
async function challengeGoneNow(c, sessionId) {
  try {
    const tree = await c.send('Page.getFrameTree', {}, sessionId);
    const w = await c.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: WORLD, grantUniveralAccess: false }, sessionId);
    const r = await c.send('Runtime.evaluate', { expression: DETECT, contextId: w.executionContextId, returnByValue: true, silent: true }, sessionId);
    const found = r && r.result && r.result.value;
    return Array.isArray(found) ? !found.some((x) => x.type === 'cloudflare_challenge') : null;
  } catch { return null; }
}
/** A challenge page gone for good: two reads that worked, GONE_GAP_MS apart, both without it (a challenge that
 *  loads itself again, or a read that failed while it changed, is not a pass). */
const GONE_GAP_MS = 1000;
async function challengeGone(c, sessionId) {
  if (await challengeGoneNow(c, sessionId) !== true) return false;
  await sleep(GONE_GAP_MS);
  return await challengeGoneNow(c, sessionId) === true;
}

/** The frame Cloudflare's challenge page shows its checkbox in (captcha-solver.cjs FRAME). */
const CF_FRAME = /^https:\/\/challenges\.cloudflare\.com\/cdn-cgi\/challenge-platform\//;
/** From the challenge's detection: the checkbox is clicked no sooner (a person reads the page first), and
 *  looked for no longer (Glassdoor's showed 10 to 25 s in, Dev 2026-12-06). */
const CLICK_AFTER_MS = 2500;
const CLICK_WINDOW_MS = 45_000;
/** Clicks on one challenge page, and the time each gives the page to go before the next. */
const CLICKS_PER_PAGE = 2;
const CLICK_SETTLE_MS = 10_000;
/** Clicks per browser, and per site, within an hour (captcha-solver.cjs CAP_HOUR, SITE_HOUR). */
const CLICK_HOUR = 10, CLICK_SITE_HOUR = 5;
/** While a person has the browser (a handoff, live.ts), the control plane writes this (image.ts CAPTCHA_HOLD_FILE). */
const HOLD_FILE = '/var/lib/pt-browser-launch/captcha-hold';
/** A headful browser's display and its socket (image.ts X_DISPLAY, X_SOCKETS): its pointer takes XTest input. */
const X_DISPLAY = ':1', X_SOCKET = '/tmp/.X11-unix/X1';
/** The window manager's config in force (image.ts HEADFUL_DISPLAY writes it from guest/openbox-rc.xml). */
const WM_CONFIG = '/run/pt-browser/openbox.xml';
/** Whether the window manager takes the display's button presses: openbox grabs the button for any mouse
 *  binding in its Frame or Client context (both cover the browser's own window), and an XTest press then
 *  never reaches Chromium. Dev, 2026-12-06, a headful guest: with the Focus/Raise press bindings of the
 *  templates before this, no xdotool click reached a page (moves did); without them, every one did, trusted,
 *  with the screen's coordinates. No config: no window manager's bindings. */
function wmTakesPresses(file = WM_CONFIG) {
  let x;
  try { x = fs.readFileSync(file, 'utf8'); } catch { return false; }
  return (x.match(/<context\s+name="(?:Frame|Client)"\s*>[\s\S]*?<\/context>/g) || []).some((c) => /<mousebind\b/.test(c));
}
/** A CDP press's pressure: an X11 mouse button's, as Chromium reports it (captcha-solver.cjs PRESS_FORCE). */
const PRESS_FORCE = 0.5;

/** Whether a handoff holds the clicks at time t: the file says until when (epoch ms); no file, or a time past, does not. */
function held(t, file) {
  let v;
  try { v = fs.readFileSync(file, 'utf8'); } catch { return false; }
  const until = Number(v.trim().split(/\s+/)[0]);
  return !Number.isFinite(until) || t < until;
}

const attr = (n, k) => { const a = n.attributes || []; for (let i = 0; i < a.length; i += 2) if (a[i] === k) return a[i + 1]; return undefined; };
const SKIP_NODES = new Set(['STYLE', 'SCRIPT', 'HEAD', 'TITLE', 'NOSCRIPT', 'TEMPLATE']);
/** The widget's visible checkbox, from its frame's document (DOM.getDocument, shadow roots pierced), or null. */
function checkboxOf(root) {
  let box = null;
  const walk = (n, hidden) => {
    if (box || SKIP_NODES.has(n.nodeName)) return;
    const h = hidden || /display:\s*none|visibility:\s*hidden/.test(attr(n, 'style') || '');
    if (!h && n.nodeName === 'INPUT' && attr(n, 'type') === 'checkbox') box = n;
    for (const c of n.children || []) walk(c, h);
    for (const c of n.shadowRoots || []) walk(c, h);
    if (n.contentDocument) walk(n.contentDocument, h);
  };
  walk(root, false);
  return box;
}

/** A box from a box model's quad: `content` for a frame (where its document starts), `border` for the checkbox. */
const boxOf = (m, q = 'border') => m && m[q] && { x: Math.min(m[q][0], m[q][6]), y: Math.min(m[q][1], m[q][3]), w: Math.abs(m[q][2] - m[q][0]), h: Math.abs(m[q][5] - m[q][1]) };
/** How far a point is from a box (0 inside it). */
const offBox = (p, b) => Math.hypot(Math.max(b.x - p.x, 0, p.x - (b.x + b.w)), Math.max(b.y - p.y, 0, p.y - (b.y + b.h)));

/** A human pointer path from a to b (captcha-solver.cjs path): a bowed curve, eased in and out, a little tremor
 *  on the way and none at the end, a Fitts-like duration, in whole pixels. Each step { x, y, dt } (CSS px, ms). */
function path(a, b, size, rnd = Math.random) {
  const d = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  const ms = 220 + 110 * Math.log2(1 + d / Math.max(8, size)) + rnd() * 180;
  const n = Math.max(10, Math.min(60, Math.round(ms / 16)));
  const bow = (rnd() - 0.5) * 0.5 * Math.min(d, 400);
  const c = { x: (a.x + b.x) / 2 - ((b.y - a.y) / d) * bow, y: (a.y + b.y) / 2 + ((b.x - a.x) / d) * bow };
  const out = [];
  let px = Math.round(a.x), py = Math.round(a.y);
  for (let i = 1; i <= n; i++) {
    const s = i / n, t = s < 0.5 ? 2 * s * s : 1 - (2 - 2 * s) ** 2 / 2;
    const jx = i < n ? (rnd() - 0.5) * 1.4 : 0, jy = i < n ? (rnd() - 0.5) * 1.4 : 0;
    const x = Math.round((1 - t) ** 2 * a.x + 2 * (1 - t) * t * c.x + t * t * b.x + jx);
    const y = Math.round((1 - t) ** 2 * a.y + 2 * (1 - t) * t * c.y + t * t * b.y + jy);
    if (x === px && y === py) { if (out.length) out[out.length - 1].dt += ms / n; continue; }
    out.push({ x, y, dt: ms / n });
    px = x; py = y;
  }
  return out;
}

/** Where the display's pointer starts its approach: a point of the page's own document (never the frame, whose
 *  moves the page does not see), below and right of the frame as a pointer from the page's middle would be. */
function startPoint(to, fb, vp, rnd = Math.random) {
  const clamp = (v, hi) => Math.max(5, Math.min(hi - 5, Math.round(v)));
  const p = { x: clamp(to.x + 60 + rnd() * 300, vp.clientWidth), y: clamp(fb.y + fb.h + 40 + rnd() * 200, vp.clientHeight) };
  return offBox(p, fb) >= 20 ? p : { x: p.x, y: clamp(fb.y - 40 - rnd() * 100, vp.clientHeight) };
}

/** xdotool's arguments for a path on the screen: each step a move to a whole pixel, then its time. */
const xdoPath = (steps) => steps.flatMap((s) => ['mousemove', String(Math.round(s.x)), String(Math.round(s.y)), 'sleep', (s.dt / 1000).toFixed(3)]);
/** One xdotool command line (chained commands) on `display`: XTest input, as the display's mouse gives. */
function xdo(display, args, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    execFile('xdotool', args, { env: { ...process.env, DISPLAY: display }, timeout: timeoutMs }, (e, out) => (e ? reject(e) : resolve(String(out || ''))));
  });
}
/** Run in an isolated world of the top document: the last trusted pointer move it got, { n, x, y } (client px). The
 *  listener is the isolated world's: the page's scripts never see it. */
const TRACK = `(() => { if (!window.__ptPtr) { const p = window.__ptPtr = { n: 0, x: -1, y: -1 };
  addEventListener('mousemove', (e) => { if (e.isTrusted) { p.x = e.clientX; p.y = e.clientY; p.n++; } }, true); }
  return JSON.stringify(window.__ptPtr); })()`;

// ── the slide rung: DataDome's "slide right" CAPTCHA, dragged in the browser itself ──
//
// DataDome answers a visitor it doubts with a 403 page whose inline `var dd={...}` names the host its CAPTCHA is served
// from (`host`, geo.captcha-delivery.com or a site's own) and the visitor's standing (`t`: fe, a challenge to pass; bv,
// banned). The page's frame on that host runs the device check first (/interstitial/) and, when that does not clear, the
// CAPTCHA (/captcha/). Its common kind is a slider with no picture ("Slide right to secure your access"): the handle
// dragged onto the target at the right of its track, DataDome sets its clearance and loads the page again. The clearance
// (the datadome cookie) is bound to the address it was earned from, so a solver elsewhere cannot earn it for the
// browser, and a managed exit is never handed to anyone: the browser drags it itself, through its own exit, and nothing
// of it leaves the guest. Dev, 2026-12-07: Yelp on a managed US exit (t=fe), one drag, the results page loaded again
// (49 businesses), and stock Chrome 158 on the same exits got the same device check and the same CAPTCHA.
//
// What it drags, and only that: a frame of the page on DataDome's own CAPTCHA host (captcha-delivery.com, over https)
// that the page's `dd` names, on DataDome's /captcha/ path, whose document shows the slider's handle and target and no
// picture (a puzzle's canvas is drawn: left alone, as is t=bv, which has no slider). A host the page names alone is
// never enough: a page that fakes DataDome's markup gets no input. The press, the drag and the release go to that
// frame's own session, at points in it, after the pointer came to the handle along a human path on the page and a hit
// test found the frame there twice; the frame's URL (host and path) is read again before the press and before the
// release. One slide per page, SLIDE_HOUR an hour and SLIDE_SITE_HOUR a site (the browser's), a press counted whatever
// follows it, none while a person has the browser (HOLD_FILE), none in a tab in the back. The one other host: a page
// the guest serves itself on its loopback (tests), whose frame is on loopback too, over http.
/** DataDome's CAPTCHA, not its device check (/interstitial/). */
const SLIDE_PATH = /^\/captcha\/?$/;
/** DataDome's frames before the CAPTCHA: its device check, which turns into the CAPTCHA when it does not clear. */
const DD_FRAME_PATH = /^\/(captcha|interstitial)\/?$/;
/** DataDome's own CAPTCHA host (geo.captcha-delivery.com and its siblings). */
const DD_HOST = /(^|\.)captcha-delivery\.com$/;
/** How long a CAPTCHA frame is given to show its slider before the rung leaves the page (to recovery's switch). */
const SLIDE_SHOW_MS = 20_000;
/** From the slider showing to the press, at least: a person reads the page first. */
const SLIDE_READ_MS = 1200;
/** After the release, how long DataDome is given to load the page again. */
const SLIDE_SETTLE_MS = 12_000;
/** Slides an hour: the browser's, and one site's of those. */
const SLIDE_HOUR = 6, SLIDE_SITE_HOUR = 3;
/** Looks a page gets at a slider it could not drag yet (the tab in the back, no box yet) before it is left. */
const SLIDE_TRIES = 3;
const LOOPBACK = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;

/** The frame URL the slide rung may drag in, for a page at `pageUrl` whose dd names `ddHost`: { t } (DataDome's
 *  standing in it), or null. Its host (with any port) must be the one the page names AND DataDome's own, over https, on
 *  the CAPTCHA's path (`path`: DataDome's frame paths, to follow it through the device check); or, for a page the
 *  guest serves itself on its loopback, a loopback frame over http. */
function slideFrameOf(url, ddHost, pageUrl, path = SLIDE_PATH) {
  if (!ddHost) return null;
  let u; try { u = new URL(url); } catch { return null; }
  if (u.host.toLowerCase() !== ddHost || !path.test(u.pathname)) return null;
  let page = null; try { page = new URL(pageUrl); } catch { /* none */ }
  const dataDome = u.protocol === 'https:' && DD_HOST.test(u.hostname.toLowerCase());
  const loopback = u.protocol === 'http:' && LOOPBACK.test(u.host) && !!page && LOOPBACK.test(page.host);
  if (!dataDome && !loopback) return null;
  return { t: u.searchParams.get('t') };
}

/** The slider in a DataDome CAPTCHA frame's DOM snapshot (DOM.getDocument depth -1): the backend node ids of its
 *  handle (.slider) and target (.sliderTarget), and whether a picture puzzle is drawn (a canvas with a height), or
 *  null when there is no handle and target. */
function sliderOf(root) {
  let handle = null, target = null, puzzle = false;
  const cls = (n) => { const a = n.attributes || []; for (let i = 0; i + 1 < a.length; i += 2) if (a[i] === 'class') return ` ${a[i + 1]} `; return ''; };
  const attr = (n, k) => { const a = n.attributes || []; for (let i = 0; i + 1 < a.length; i += 2) if (a[i] === k) return a[i + 1]; return null; };
  const walk = (n, depth) => {
    if (!n || depth > 60) return;
    if (n.nodeType === 1) {
      const c = cls(n);
      if (!handle && / slider /.test(c)) handle = n.backendNodeId;
      if (!target && / sliderTarget /.test(c)) target = n.backendNodeId;
      if (n.nodeName === 'CANVAS' && Number(attr(n, 'height') || 0) > 0 && !/^(0|)$/.test(String(attr(n, 'height')))) puzzle = true;
    }
    for (const k of n.children || []) walk(k, depth + 1);
    if (n.contentDocument) walk(n.contentDocument, depth + 1);
    for (const k of n.shadowRoots || []) walk(k, depth + 1);
  };
  walk(root, 0);
  return handle && target ? { handle, target, puzzle } : null;
}

/** A person's drag of a slider handle from a to b (CSS px, page or frame alike): eased in and out over 0.65 to 1.1 s,
 *  a little overshoot near the end that settles back, a slight rise and tremor in y, whole pixels. { x, y, dt }[]. */
function dragPath(a, b, rnd = Math.random) {
  const ms = 650 + rnd() * 450, n = Math.max(24, Math.round(ms / 16));
  const out = [];
  let px = Math.round(a.x), py = Math.round(a.y);
  for (let i = 1; i <= n; i++) {
    const s = i / n, t = s < 0.5 ? 4 * s * s * s : 1 - (-2 * s + 2) ** 3 / 2;
    const over = s > 0.82 && i < n ? Math.sin(((s - 0.82) / 0.18) * Math.PI) * (2 + rnd() * 3) : 0;
    const x = Math.round(a.x + (b.x - a.x) * t + over + (i < n ? (rnd() - 0.5) * 1.2 : 0));
    const y = Math.round(a.y + (b.y - a.y) * t - Math.sin(s * Math.PI) * 1.5 + (i < n ? (rnd() - 0.5) * 1.4 : 0));
    const dt = (ms / n) * (0.7 + rnd() * 0.6);
    if (x === px && y === py) { if (out.length) out[out.length - 1].dt += dt; continue; }
    out.push({ x, y, dt });
    px = x; py = y;
  }
  const last = out[out.length - 1];
  if (!last || last.x !== Math.round(b.x) || last.y !== Math.round(b.y)) out.push({ x: Math.round(b.x), y: Math.round(b.y), dt: 40 + rnd() * 60 });
  return out;
}

// reCAPTCHA v2 has no wait: it never passes by itself (its checkbox needs a click, the invisible one the site's
// execute). Turnstile has none either: where it passes by itself, it does so later than a solve answers. On Dev
// through the managed US exit (2026-12-07, no agent, 13 passes on 3 sites), every pass came 6.5 to 12.6 s after its
// sitekey was in the page; the solver answers a Turnstile in about 1.5 s. A 6 s wait (timed from the detection, a
// moment after the sitekey shows) caught 4 of 20 passes on one of those sites, each about 6 s in, and cost every
// other widget there 6 s before its solve. A widget is now solved as soon as it is found, the speed bought with the
// solves those few free passes saved. The challenge page waits for a pass without a checkbox, and stops waiting once
// one shows: a page that shows its checkbox waits for the click and passes by itself no more (WAIT_STEP_MS,
// checkboxShown).
// `turnstile_click`: where the click is on (b2), a Turnstile widget is still waited on this long at least: the window
// in which its checkbox, once shown, is clicked first (a free pass, clickWidget) before the solver.
const WIDGET_CLICK_WAIT_MS = 6000;
const DEFAULT_WAIT = { turnstile: 0, turnstile_click: WIDGET_CLICK_WAIT_MS, cloudflare_challenge: 10000, recaptcha_v2: 0, recaptcha_v3: 0, aws_waf: 3000, geetest: 1500 };
/** How often the wait looks again: a pass, or a checkbox that ends it. */
const WAIT_STEP_MS = 500;
/** The frames a CAPTCHA provider draws its widget or its challenge in. One that commits is the signal to look at its
 *  host document now, not at the next scan (SCAN_EVERY_MS later, SCAN_SLOW_EVERY_MS after the first minute). */
const CAPTCHA_FRAME = /^https:\/\/((www\.)?(google\.com|recaptcha\.net)\/recaptcha\/(api2|enterprise)\/(anchor|bframe)|challenges\.cloudflare\.com\/cdn-cgi\/challenge-platform\/|([\w-]+\.)*hcaptcha\.com\/)/;
/** How soon after that signal the host document is looked at. */
const FRAME_SIGNAL_MS = 50;
/** Click-first for a Turnstile widget (where the click is on): its checkbox is clicked no sooner than this after the
 *  detection (a person sees it first), and only when it shows within the click window (wait.turnstile_click): a managed
 *  widget whose checkbox comes later (peet.ws's, 8 to 13 s in through a residential exit on Dev, 2026-12-06) goes to
 *  the solver at the wait's end, as it did, rather than wait for it. */
const WIDGET_CLICK_AFTER_MS = 700;
/** Run on the element that had the focus before a widget's click: an editable field gets it back, so a client typing
 *  there keeps typing into it (a person's click would leave it in the widget). */
const REFOCUS = 'function () { if (this && this.isConnected && (/^(INPUT|TEXTAREA|SELECT)$/.test(this.tagName) || this.isContentEditable) && document.activeElement !== this) this.focus({ preventScroll: true }); }';

/** A Turnstile widget's frame on Cloudflare's challenge platform names the widget's sitekey in its path
 *  (.../turnstile/f/av0/rch/<id>/<sitekey>/auto/...; a test key starts 1x, 2x or 3x). turnstile.render draws the frame
 *  into a closed shadow root, which no DOM read sees: the frame's own target (its URL) is how such a widget is found. */
const TS_SITEKEY = /\/turnstile\/[^?#]*?\/([0-3]x[0-9A-Za-z_-]{16,})(?:[/?#]|$)/;
/** Run in the widget's host document: its response field holds a token (the widget passed). */
const TS_FILLED = `(() => Array.from(document.querySelectorAll('input[name="cf-turnstile-response"]')).some((i) => (i.value || '').length > 20))()`;

/** Types drawn in Cloudflare's challenge platform frame, whose checkbox (challengeBox) ends the wait. */
const CHECKBOX_TYPES = new Set(['turnstile', 'cloudflare_challenge']);
/** Types whose solve is a cookie bound to the exit: a page that comes back after one rejected it. */
const CLEARANCE = new Set(['cloudflare_challenge', 'aws_waf']);
/** Hard challenges (no wait passed them) on one site within HARD_WINDOW_MS before the exit moves. */
const MOVE_AFTER = 3;
const HARD_WINDOW_MS = 10 * 60_000;
/** Types a solve can do nothing for without the site's own action (reCAPTCHA v3 has no widget:
 *  its token is asked for by the site's script with an action only the site knows). */
const AUTO_SKIP = new Set(['recaptcha_v3']);
/** Types whose token holds on any document of its host that shows the same widget: it is bound to the sitekey and the
 *  host (and the action, cdata and data-s the widget names), not to the document, and lives minutes (reCAPTCHA v2 2,
 *  Turnstile 5); one the page never received was never used. A solve of one that answers after its document went away
 *  (the site loaded the page again, redirected back to the same form) is carried to that widget on the tab's next
 *  document of the host, instead of paying for a second solve there. Clearances (a cookie and a reload) and GeeTest
 *  (its challenge or lot is the page load's own) are not carried. */
const CARRY_TYPES = new Set(['turnstile', 'recaptcha_v2']);
/** How long such a solve waits, from its answer, for the same widget on the tab's next document of the host; then the
 *  token is dropped (page_navigated). */
const CARRY_MS = 8000;
/** A reCAPTCHA v2 widget takes its token in the response field its script draws with it: a token put in before that
 *  field exists goes nowhere (a solve answered 260 ms after the detection on Google's demo page, Dev 2026-12-07, and a
 *  carried one the moment the next page's markup showed the widget). While the page loads reCAPTCHA's script and its
 *  field is not drawn yet, such a token waits until the field is there, looked for every READY_STEP_MS: with the carry it
 *  is kept (CARRY_MS), looked for READY_WAIT_MS at a time; without it, it waits on its own document (READY_HOLD_MS). A
 *  widget no script will draw takes it at once (its callback, as before). Turnstile's field is made when missing
 *  (injectTurnstile). */
const READY = { recaptcha_v2: `!!document.querySelector('textarea[name="g-recaptcha-response"], textarea[id^="g-recaptcha-response"]')
  || !document.querySelector('script[src*="/recaptcha/api.js"], script[src*="/recaptcha/enterprise.js"]')` };
const READY_WAIT_MS = 2000;
const READY_STEP_MS = 200;
/** Without the carry, how long such a token waits for its field on the document it was asked for (fieldOrTimeout). Written
 *  at once it went nowhere and the widget was done for that document: on Google's demo page (Prod us-east, 2026-12-10/11)
 *  every solve answered in under 0.9 s (5 of 50) left the field empty to the client's 120 s deadline, every slower one
 *  (1.4 to 80 s) filled it. The client, polling every 1.5 s, first saw the widget's frame 1.5 to 8.4 s after its navigation
 *  began, so 20 s holds the slowest twice over; the token lives 2 minutes. */
const READY_HOLD_MS = 20_000;
/** How long the agent waits for one answer about a solve. The control plane answers a new solve within the solver's
 *  createTask (at most 15 s, captchaSolver.ts), its hold (25 s, captcha.ts HOLD_MS) and one ask that started inside the
 *  hold (at most 15 s): 55 s; a later look within the hold and the ask. At 40 s the agent could give up on a solve the
 *  control plane still followed, and the solver's answer was then paid for and never used. */
const SOLVE_CALL_MS = 60_000;
/** After a clearance is set and the page loaded again, how long before a challenge still there counts as rejected. */
const SETTLE_MS = 8000;
const REPEAT_HOLD_MS = 10 * 60_000;
const SCAN_EVERY_MS = 2000;
const SCAN_FAST_FOR_MS = 60_000;
const SCAN_SLOW_EVERY_MS = 15_000;
/** How long a top document settles before its verdict (redirects, a challenge's own script). */
const VERDICT_SETTLE_MS = 1500;
/** An empty page counts only after this long (a single-page app renders after load). */
const EMPTY_AFTER_MS = 4000;
/** Hosts kept as loaded on the datacenter address, the newest. */
const DIRECT_OK_MAX = 100;
/** Block reports per host on one egress (the control plane wants auto.ts EVIDENCE_TO_DIRECT on the exit). */
const REPORTS_PER_HOST = 2;
/** Egress changes one tab's pages may cause: a chain of hostile pages in one tab cannot spend the
 *  browser's changes (the control plane also keeps the last two for moves and the return). */
const CHANGES_PER_TAB = 2;
/** How often an agent on the exit asks the control plane for the egress: a browser past its
 *  residential budget is taken back to the datacenter address there (auto.ts egressNow). */
const STATE_EVERY_MS = 30_000;
/** Clean loads on the exit that make one ask to go back to the datacenter address (auto.ts RETURN_AFTER). */
const CLEAN_TO_ASK = 5;
/** Chromium's connections are ended at most this often: a page cannot make the guest reset them in a loop. */
const RESET_EVERY_MS = 15_000;
/** First-page recovery: how long DataDome's device check is given to clear by itself. On Yelp (Dev,
 *  2026-12-06, managed US) it turned into DataDome's CAPTCHA frame (t=fe) 6-7 s after the load. */
const RECOVER_DD_WAIT_MS = 15_000;
/** How long after a switch's answer was cut the agent asks again: the push (at most ~3 s with its waits)
 *  and the control plane's record of the switch are in by then. */
const RECOVER_ASK_AGAIN_MS = 4_000;
/** The exit ladder's switching time for one site, by default (the config's recover_budget_ms is the control plane's). */
const RECOVER_BUDGET_MS = 8_000;
/** A 429 right after a solve: the wait before the page again, at least (Retry-After is honoured above
 *  it, up to RETRY_MAX_MS). Reddit's 429 says Retry-After: 0; its page loaded again on the same exit 2 of 2
 *  after 3 s and 3 of 3 after 30 s, with the one solve (Dev, 2026-12-06). */
const RETRY_MIN_MS = 3_000;
const RETRY_MAX_MS = 30_000;
/** How soon after a solve on a site a 429 there counts as the solve's (the form's post, ~2-7 s on Reddit). */
const RETRY_AFTER_SOLVE_MS = 60_000;
/** No second solve on a site that rate-limited the exit right after one: the solve passed, the rate did not. */
const RATE_HOLD_MS = 10 * 60_000;

// ── the platform rung: the browser's platform switched for a site that refuses the one it has ──
//
// A site can refuse a browser for the platform it presents, whatever its exit (Dev, 2026-12-07):
//   - DataDome's device check bans a Windows or macOS browser outright: 18 of 19 Windows and 2 of 2 macOS on Yelp were
//     banned after the check (t=bv, no CAPTCHA), whatever the GPU and fonts said; Linux got the slider (12 of 15);
//   - a Cloudflare rule some sites run refuses a Linux desktop's user agent ("Page blocked ... your browser looks like an
//     automated program", 403): Edina Realty refused Linux 2 of 2 and served the Windows identity 2 of 2.
// Where the org has it (browserPlatformAuto: the config's `platform_auto`), the agent switches the browser's platform
// for that site once, and loads the page again: Linux after DataDome's device-check ban of another platform, Windows
// after that Cloudflare block of Linux. The switch is the identity only (the user agent and its client hints,
// navigator.platform, the WebGL GPU, the speech voices), which the control plane drew for this browser at its create
// (`alt`); the CDP proxy puts it on every session for its next document, without restarting Chromium, so a client keeps
// its connection (cdp-proxy.cjs PERSONA_FILE). The window, screen and fonts Chromium started with stay. The page after
// the switch is reported (passed or not), and the control plane remembers per org and host the platform that passed:
// the next browser takes it at its first page of that host (`hosts`). At most PLATFORM_SWITCHES a browser, one per host.
const PLATFORM_SWITCHES = 2;
/** How long, from a page's start, a switched page is given to show it passed (DataDome's device check runs first). */
const PLATFORM_SETTLE_MS = 10_000;
/** The identity fields a platform switch replaces (fingerprint.ts); the rest of the fingerprint stays. */
const IDENTITY_FIELDS = ['platform', 'userAgent', 'uaMetadata', 'navigatorPlatform', 'webgl', 'voices'];
/** That Cloudflare rule's block page text (403). */
const CF_UA_BLOCK = /your browser looks like an automated program/i;
const LAUNCH_FP_FILE = '/var/lib/pt-browser-launch/fp';
const PERSONA_FILE = '/var/lib/pt-browser-launch/persona';
/** The rung's own state across an agent restart (root's, 0600): the switches made and the hosts they were for. */
const PLATFORM_STATE_FILE = '/var/lib/pt-browser-launch/platform-state.json';
/** DataDome's device check: its frame's path on its CAPTCHA host. */
const DD_CHECK_PATH = /^\/interstitial\/?$/;
const GUEST_ENV_FILE = '/etc/pt-env';
const APP_LOG_FILE = '/var/log/pt-app.log';
/** How long the CDP proxy is given to put a switched identity on its sessions. */
const PERSONA_WAIT_MS = 6000;

/**
 * Whether a page refuses the platform the browser presents, and the platform to switch to: { signal, want } or null.
 * `facts`: blockFacts; `frames`: the page's frames ({ url }); `sawCheck`: DataDome's device check ran in this document
 * (an /interstitial/ frame); `platform`: the browser's now. DataDome's ban of a non-Linux browser counts only after its
 * device check: a ban at the first request is the exit's (recovery's).
 */
function platformSignal({ facts, frames, sawCheck, platform }) {
  if (!facts) return null;
  if (platform !== 'linux' && sawCheck && facts.status >= 400 && facts.dd && facts.dd.host
    && (frames || []).some((f) => { const x = slideFrameOf(f.url, facts.dd.host, facts.url); return !!x && x.t === 'bv'; })) {
    return { signal: 'datadome_device_ban', want: 'linux' };
  }
  if (platform === 'linux' && facts.status === 403 && CF_UA_BLOCK.test(`${facts.title || ''} ${facts.text || ''}`)) {
    return { signal: 'cloudflare_ua_block', want: 'windows' };
  }
  return null;
}

/** Whether a page still refuses the browser the way the platform rung acts on: DataDome's ban (its CAPTCHA frame with
 *  t=bv on the host its block names) or that Cloudflare rule's block. Pure. */
function refusedAgain(facts, frames) {
  if (!facts) return false;
  const ddBan = !!(facts.dd && facts.dd.host) && (frames || []).some((f) => { const x = slideFrameOf(f.url, facts.dd.host, facts.url); return !!x && x.t === 'bv'; });
  return ddBan || (facts.status === 403 && CF_UA_BLOCK.test(`${facts.title || ''} ${facts.text || ''}`));
}

/** A fingerprint with another platform's identity fields (the rest of it as it is). Pure. */
function withIdentity(fp, identity) {
  const out = { ...fp };
  for (const k of IDENTITY_FIELDS) { if (identity[k] !== undefined) out[k] = identity[k]; else delete out[k]; }
  return out;
}
/** The identity fields of a fingerprint. Pure. */
function identityOf(fp) {
  const out = {};
  for (const k of IDENTITY_FIELDS) if (fp && fp[k] !== undefined) out[k] = fp[k];
  return out;
}

/** The browser's fingerprint now: the launch file's, else the create's env. */
function currentFp(fpFile = LAUNCH_FP_FILE, envFile = GUEST_ENV_FILE) {
  let b = '';
  try { b = fs.readFileSync(fpFile, 'utf8').trim(); } catch { /* none written */ }
  if (!b) { try { const l = fs.readFileSync(envFile, 'utf8').split('\n').filter((x) => x.startsWith('PT_BROWSER_FP=')).pop(); b = l ? l.slice(14) : ''; } catch { /* none */ } }
  if (!b) return null;
  try { return JSON.parse(Buffer.from(b, 'base64').toString('utf8')); } catch { return null; }
}

/** The CDP proxy's process (node <run dir>/cdp-proxy.js), or 0. */
function proxyPid() {
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    let c = ''; try { c = fs.readFileSync(`/proc/${d}/cmdline`, 'utf8'); } catch { continue; }
    const a = c.split('\0');
    if (/(^|\/)node$/.test(a[0]) && /\/cdp-proxy\.js$/.test(a[1] || '')) return Number(d);
  }
  return 0;
}

/** The guest's switch: the fingerprint with the new identity in the launch file (root's, 0644, as a launch writes it), a
 *  nonce beside it, SIGUSR2 to the CDP proxy, then its `persona <nonce>: ` line in the log. True once it is on. */
async function applyPlatformInGuest(fp, nonce, files = { fp: LAUNCH_FP_FILE, persona: PERSONA_FILE, log: APP_LOG_FILE }, pidOf = proxyPid, waitMs = PERSONA_WAIT_MS) {
  const pid = pidOf();
  if (!pid) return false;
  const put = (file, text) => { fs.writeFileSync(`${file}.new`, text, { mode: 0o644 }); fs.renameSync(`${file}.new`, file); };
  let before = null; try { before = fs.readFileSync(files.fp); } catch { /* none written: the env's */ }
  let start = 0; try { start = fs.statSync(files.log).size; } catch { /* none */ }
  let on = false;
  try {
    put(files.fp, Buffer.from(JSON.stringify(fp)).toString('base64') + '\n');
    put(files.persona, `${nonce}\n`);
    process.kill(pid, 'SIGUSR2');
    for (const end = Date.now() + waitMs; Date.now() < end;) {
      await sleep(100);
      let tail = '';
      try { const fd = fs.openSync(files.log, 'r'); const size = fs.fstatSync(fd).size; const n = Math.min(65536, Math.max(0, size - start)); const buf = Buffer.alloc(n); fs.readSync(fd, buf, 0, n, size - n); fs.closeSync(fd); tail = buf.toString('utf8'); } catch { /* none */ }
      if (tail.includes(`persona ${nonce}: `)) { on = true; break; }
      if (tail.includes(`persona ${nonce} failed`)) break;
    }
    return on;
  } finally {
    // The nonce goes either way (the proxy, not root, cannot remove it): a later SIGUSR2 is a refit again. A switch
    // that did not go on leaves the fingerprint as it was, so nothing puts it on later behind the agent's back.
    try { fs.unlinkSync(files.persona); } catch { /* none */ }
    if (!on) {
      try { if (before) put(files.fp, before); else fs.unlinkSync(files.fp); } catch { /* as it is */ }
    }
  }
}

/** The rung's state an earlier agent of this browser kept (PLATFORM_STATE_FILE): { switches, hosts: { host: platform },
 *  alt: { platform: identity } (the identity it switched from too) }. */
function readPlatformState(file) {
  const none = { switches: 0, hosts: {}, alt: {} };
  if (!file) return none;
  try {
    const o = JSON.parse(fs.readFileSync(file, 'utf8'));
    const obj = (x) => (x && typeof x === 'object' && !Array.isArray(x) ? x : {});
    return { switches: Number.isInteger(o.switches) ? o.switches : 0, hosts: obj(o.hosts), alt: obj(o.alt) };
  } catch { return none; }
}

/** Whether a frame URL is DataDome's device check (its /interstitial/ frame) on its CAPTCHA host: https on
 *  captcha-delivery.com, or loopback under a loopback page (tests). Pure. */
function ddCheckFrame(url, pageUrl) {
  let u; try { u = new URL(url); } catch { return false; }
  if (!DD_CHECK_PATH.test(u.pathname)) return false;
  if (u.protocol === 'https:' && DD_HOST.test(u.hostname.toLowerCase())) return true;
  let page = null; try { page = new URL(pageUrl); } catch { /* none */ }
  return u.protocol === 'http:' && LOOPBACK.test(u.host) && !!page && LOOPBACK.test(page.host);
}

/**
 * The agent: one CDP connection to the browser, every page watched. `solve(cap)` answers
 * { solution } or { error, code }; `report(event)` takes the events (both the control plane's in
 * the guest, the harness's in tests). `once`: one pass over the pages, the result returned.
 */
class Agent {
  constructor({ url, solve, moveExit, report, log, wait, WS, auto = true, onlyType, action, solving = true, egress = null, reportBlock, reportWorked, reportClean, readEgress, resetSockets,
    recover = false, reportRecover, reportRecoverResult, recoverSwitches = 1, recoverBudgetMs = RECOVER_BUDGET_MS, recoverCf = false, recoverPx = false,
    click = false, slide = false, carry = false, platformAuto = null, applyPlatform = null, reportPlatform = null, readFp = null, platformStateFile = null,
    display = null, holdFile = HOLD_FILE, challengeFrame = CF_FRAME, wmConfig = WM_CONFIG, rnd = Math.random, readyHoldMs = READY_HOLD_MS }) {
    Object.assign(this, { url, solve, moveExit: moveExit || null, report: report || (() => {}), log: log || (() => {}), WS, auto, onlyType, action });
    // Without the carry, how long a token that answered before its widget's field waits for it (fieldOrTimeout).
    this.readyHoldMs = Math.max(0, Number(readyHoldMs) || 0);
    // First-page block recovery (never beside mode "auto"'s own egress ladder): reportRecover(body) →
    // the control plane's answer (an exit switched, or why not); reportRecoverResult(body) after the
    // page loaded again, so the control plane remembers the route that passed (or did not).
    this.recover = !!recover && !egress;
    this.reportRecover = reportRecover || null;
    this.reportRecoverResult = reportRecoverResult || (() => Promise.resolve());
    this.firstSite = null; // the site of the browser's first web page: the only one a whole-browser switch is for
    // The exit ladder: at most recoverSwitches exits a site, while the switches' own time stays inside recoverBudgetMs.
    this.recoverSwitches = Math.max(1, Math.min(10, Number(recoverSwitches) || 1));
    // Cloudflare's edge refusing the exit outright is a switch too (the org's browserBlockCloudflare).
    this.recoverCf = recoverCf === true;
    // PerimeterX's challenge on a first page is a switch without the ladder too (the org's browserBlockPerimeterX): one a site.
    this.recoverPx = recoverPx === true;
    this.recoverBudgetMs = Math.max(0, Number(recoverBudgetMs) || 0);
    this.switched = new Map(); // site → { n: exits asked for, spent: ms the switches took }
    this.retried = new Set(); // sites loaded again after a 429 (once per site)
    this.recovering = new Map(); // host → signal: switched for it, its next page's outcome is reported
    this.solvedAt = new Map(); // site → { at, url }: the last solve put into a page of the site
    this.rateHeld = new Map(); // site → until: rate-limited right after a solve, no second solve
    // `click`: the click rung on Cloudflare's challenge page (the control plane's captcha.click); `display`: the
    // headful browser's X display, whose pointer it clicks with (null: Chromium input). `challengeFrame`: the
    // checkbox's frame URL (tests serve their own); `holdFile`: a handoff's hold.
    Object.assign(this, { click: !!click, display, holdFile, challengeFrame, wmConfig, rnd });
    this.clicks = []; // { t, site }: the clicks of the last hour
    // `slide`: the slide rung on DataDome's "slide right" CAPTCHA (the control plane's captcha.slide).
    this.slide = !!slide;
    this.slides = []; // { t, site }: the slides of the last hour
    this.slid = new Set(); // sites the slide rung is done with (slid, or left): recovery may switch for them
    this.slideHeld = new Map(); // site → until: DataDome rejected a slide there, none again before then
    // `platformAuto`: the platform rung (the control plane's browserPlatformAuto): { platform, alt: { linux?, windows? }
    // identities, hosts: { host: platform } remembered for the org }. `applyPlatform(fp, nonce)` puts a fingerprint on
    // (the guest's: applyPlatformInGuest); `reportPlatform(body)` tells the control plane the page after a switch.
    // An agent started again after a switch (its supervisor) takes the platform from the fingerprint as it is now, and
    // the switches, their hosts and the identity switched from from `platformStateFile` (the guest's
    // PLATFORM_STATE_FILE), which each switch writes: so it can still switch back, and its bounds hold.
    const pa = platformAuto && typeof platformAuto === 'object' && typeof platformAuto.platform === 'string' ? platformAuto : null;
    this.platformAuto = !!pa;
    this.readFp = readFp || currentFp;
    this.platformStateFile = platformStateFile;
    const kept = pa ? readPlatformState(platformStateFile) : { switches: 0, hosts: {}, alt: {} };
    this.platformAlt = { ...(pa && pa.alt && typeof pa.alt === 'object' ? pa.alt : {}), ...kept.alt };
    this.platformHosts = new Map(pa && pa.hosts && typeof pa.hosts === 'object' ? Object.entries(pa.hosts).filter(([, v]) => typeof v === 'string') : []);
    let now = null; try { now = pa ? this.readFp() : null; } catch { /* none */ }
    this.platform = pa ? (now && typeof now.platform === 'string' ? now.platform : pa.platform) : null;
    // host → { from, to, nav, signal, pending }: a switch made for it (one an earlier agent made: no report owed).
    this.platformSwitched = new Map(Object.entries(kept.hosts).filter(([, v]) => typeof v === 'string').map(([h, to]) => [h, { from: null, to, nav: -1, signal: 'kept', pending: false }]));
    this.platformSwitches = Math.max(0, Math.min(PLATFORM_SWITCHES, kept.switches));
    this.applyPlatform = applyPlatform || applyPlatformInGuest;
    this.reportPlatform = reportPlatform || (() => Promise.resolve());
    this.pointer = new Map(); // page session → where its CDP pointer is
    // `solving`: CAPTCHAs are worked on by this agent (captcha auto, or a manual pass).
    // `egress`: mode "auto"'s egress now ('direct' | 'residential'), null when the browser's egress is
    // fixed; then reportBlock(body) → the control plane's answer, reportWorked(body), resetSockets().
    this.solving = solving;
    this.egress = egress;
    // The egress before the last change, and when that change was in force (its connections reset):
    // a document committed before then was fetched on the old one (a block page that navigates by
    // itself, PerimeterX's, commits again on its own).
    this.prevEgress = egress;
    this.changedAt = 0;
    this.lastReset = 0; // when Chromium's connections were last ended (resets are rate-limited)
    this.blockedDirect = new Set(); // hosts blocked on the datacenter address: their loads never count toward going back
    this.cleanOnExit = []; // clean loads on the exit since the last ask, for the way back to direct
    this.reportClean = null; // (body) → the control plane's answer to clean loads on the exit
    this.reportBlock = reportBlock || null;
    this.reportWorked = reportWorked || (() => Promise.resolve());
    this.reportCleanFn = reportClean || null;
    this.readEgress = readEgress || null; // () → the control plane's egress now (GET /egress)
    this.resetSockets = resetSockets || (() => Promise.resolve());
    this.directOk = new Set(); // hosts whose top document loaded on the datacenter address
    this.asked = new Map(); // host|egress → reports: at most REPORTS_PER_HOST per host on each egress
    this.changed = new Map(); // host → signal: the egress changed for it, its next clean page is reported
    this.wait = { ...DEFAULT_WAIT, ...(wait || {}) };
    this.targets = new Map(); // sessionId → { targetId, type, url, navAt, nav, done, timer, leaving }
    this.busy = new Set(); // keys of CAPTCHAs being worked on
    // `carry` (the control plane's captcha.carry, off by default): CARRY_TYPES, by tab and widget (carryKey): the solves
    // asked and not answered yet (the same widget on the tab's next document waits for that answer, no second solve),
    // and the answers whose document went away, each kept CARRY_MS for the same widget on the tab's next document of
    // its exact host. One owner per target widget (capKey): `asking`, the looks that asked the solver for theirs (a
    // carried token is then dropped, not put in beside theirs); `preempted`, the looks a carried token went in ahead of
    // while they still waited or clicked (they end without a solve, with that token's result).
    this.carry = !!carry;
    this.inflight = new Map(); // carryKey → solves asked
    this.carried = new Map(); // carryKey → { solution, id, host, view, t0, until, timer }
    this.asking = new Set(); // capKey
    this.landing = new Set(); // capKey: a carried token is going into it (from its claim to its done): no look starts on it, none asks
    this.yielded = new Map(); // capKey → the pass its own look saw while a carried token was going in (land reports it if it was the widget's own)
    this.preempted = new Map(); // capKey → the carried token's result
    this.hard = new Map(); // site → [times a hard challenge reached the solver rung]
    this.moved = new Set(); // sites the exit moved for (rung d, once per site)
    this.held = new Map(); // site → until: left alone
    this.stopped = false;
  }

  async start() {
    this.c = await connect(this.url, this.WS);
    this.c.on((m) => this.onEvent(m));
    await this.c.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    return this;
  }

  stop() { this.stopped = true; for (const t of this.targets.values()) clearTimeout(t.timer); for (const e of this.carried.values()) clearTimeout(e.timer); this.c?.close(); }

  onEvent(m) {
    const p = m.params || {};
    if (m.method === '__closed') { this.closed = true; return; }
    if (m.method === 'Target.attachedToTarget') {
      const t = p.targetInfo || {};
      if (t.type !== 'page' && t.type !== 'iframe') return;
      // `done`: the CAPTCHAs worked on in this document; a navigation (a reload included) starts afresh.
      // `parent`: the session whose auto-attach brought it (an out-of-process frame's page).
      const s = { targetId: t.targetId, type: t.type, url: t.url, parent: m.sessionId || null, navAt: Date.now(), nav: 0, done: new Set(), timer: 0, judged: -1,
        recovered: -1, loaderId: null, doc: null };
      // A frame's page document when it attached: a frame of an earlier document (its events may still come in after
      // the page went on) never speaks for the page's document now.
      const pg0 = s.parent ? this.targets.get(s.parent) : null;
      s.pageNav = pg0 ? pg0.nav : -1;
      this.targets.set(p.sessionId, s);
      // A frame attached on DataDome's device check (it may have gone on to its CAPTCHA before its own navigations
      // reach this session): read from its URL at the attach.
      if (t.type === 'iframe') this.ddCheckSeen({ ...s, frameUrl: t.url || '' });
      const q = (method, params) => this.c.send(method, params, p.sessionId).catch(() => null);
      // Page events on this session only (a client's sessions do not see them), and this target's
      // own out-of-process frames. Nothing held, nothing run in the page. With recovery, the page's
      // responses too (Network on this session only, no body kept: buffers of 0).
      // Right behind Page.enable, a page's document now: a navigation that committed before the enable took effect sends
      // no event (one seen meanwhile is newer and wins).
      Promise.all([q('Page.enable'),
        t.type === 'page' ? q('Page.getFrameTree').then((r) => {
          const f = r && r.frameTree && r.frameTree.frame;
          if (f && f.url && s.nav === 0) { s.url = f.url; s.loaderId = f.loaderId || null; }
        }) : null,
        q('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }),
        this.recover && t.type === 'page' ? q('Network.enable', { maxTotalBufferSize: 0, maxResourceBufferSize: 0 }) : null])
        .then(async () => {
          // The slide rung reads a frame's URL from its own navigations; one that committed before Page.enable took
          // effect is read once here (a navigation seen meanwhile is newer and wins).
          if ((this.slide || this.platformAuto) && t.type === 'iframe') {
            const r = await this.c.send('Target.getTargetInfo', { targetId: t.targetId }).catch(() => null);
            if (s.frameUrl === undefined && r && r.targetInfo) { s.frameUrl = r.targetInfo.url || ''; this.ddCheckSeen(s); }
          }
          this.schedule(p.sessionId, 500);
        });
      return;
    }
    if (m.method === 'Target.detachedFromTarget') { const s = this.targets.get(p.sessionId); if (s) clearTimeout(s.timer); this.targets.delete(p.sessionId); return; }
    const s = this.targets.get(m.sessionId);
    if (!s) return;
    if (m.method === 'Network.responseReceived') {
      // The top document's main response (a page target's main frame has the target's id).
      if (p.type === 'Document' && p.frameId === s.targetId && p.response) s.doc = { loaderId: p.loaderId, status: p.response.status, headers: blockHeaders(p.response.headers) };
      return;
    }
    // `leaving`: a navigation of the target's own document has started and not committed: its document is going away
    // (a token put into it now is lost with it).
    if (m.method === 'Page.frameStartedLoading' && p.frameId === s.targetId) s.leaving = true;
    if (m.method === 'Page.frameStoppedLoading' && p.frameId === s.targetId) s.leaving = false;
    if (m.method === 'Page.frameNavigated' && p.frame && !p.frame.parentId) { s.url = p.frame.url; s.loaderId = p.frame.loaderId || null; s.navAt = Date.now(); s.nav++; s.done = new Set(); s.leaving = false; this.schedule(m.sessionId, 300); }
    // An out-of-process frame's own document now (the slide rung reads it from here: no call per look).
    if (m.method === 'Page.frameNavigated' && p.frame && s.type === 'iframe' && p.frame.id === s.targetId) {
      s.frameUrl = p.frame.url || '';
      this.ddCheckSeen(s);
    }
    if (m.method === 'Page.loadEventFired' || m.method === 'Page.frameStoppedLoading') this.schedule(m.sessionId, 200);
    // A CAPTCHA's frame committed: its host document now. An out-of-process frame's own root is hosted by the session
    // that attached it; any other frame by this session's document.
    if (m.method === 'Page.frameNavigated' && p.frame && CAPTCHA_FRAME.test(p.frame.url || '')) {
      const root = p.frame.id === s.targetId || !p.frame.parentId;
      this.schedule(root && s.type === 'iframe' && s.parent ? s.parent : m.sessionId, FRAME_SIGNAL_MS);
    }
  }

  schedule(sessionId, ms) {
    const s = this.targets.get(sessionId);
    if (!s || this.stopped || !this.auto) return;
    clearTimeout(s.timer);
    s.timer = setTimeout(() => this.tick(sessionId), ms);
  }

  async tick(sessionId) {
    const s = this.targets.get(sessionId);
    if (!s || this.stopped) return;
    try { await this.pass(sessionId); } catch (e) { this.log('captcha scan:', e.message); }
    if (!this.targets.has(sessionId)) return;
    // Nothing more to look at on this document: an agent that does not solve stops once it judged.
    if (!this.solving && (s.type !== 'page' || ((!this.egress || s.judged === s.nav) && (!this.recover || s.recovered === s.nav)
      && (!this.platformAuto || s.platDone === s.nav)))) return;
    const fast = Date.now() - s.navAt < SCAN_FAST_FOR_MS;
    this.schedule(sessionId, fast ? SCAN_EVERY_MS : SCAN_SLOW_EVERY_MS);
  }

  /** One look at a target: its top document's verdict (mode "auto") or its block class (recovery),
   *  then each open CAPTCHA found is worked on (once at a time). */
  async pass(sessionId, opts = {}) {
    // DataDome's "slide right" CAPTCHA, dragged here (the slide rung): before recovery, which would switch the exit.
    // A site that refuses the browser's platform (the platform rung): before anything that would act on its block.
    if (!opts.manual && this.platformAuto && await this.platformRung(sessionId)) return [];
    if (!opts.manual && this.slide && this.solving && await this.slideRung(sessionId)) return [];
    if (!opts.manual && this.recover && await this.recoverPage(sessionId)) return [];
    if (!opts.manual && this.egress && await this.judge(sessionId)) return [];
    if (!opts.manual && !this.solving) return [];
    const caps = await this.scan(sessionId);
    const t = this.targets.get(sessionId);
    const results = [];
    for (const cap of caps) {
      if (cap.solved) continue;
      if (this.onlyType && cap.type !== this.onlyType) continue;
      const key = capKey(sessionId, cap);
      if (this.busy.has(key) || this.landing.has(key)) continue;
      if (!opts.manual && AUTO_SKIP.has(cap.type)) continue;
      // With the carry on: a solve kept for this widget (its document went away, or it could not take the token yet):
      // put in here, no second solve. A widget done on this document still gets one kept for it.
      const ck = this.carry && !opts.manual ? carryKey(sessionId, cap) : null;
      const carried = ck ? this.takeCarry(ck, cap) : null;
      if (!carried && !opts.manual && t && t.done.has(key)) continue;
      if (opts.manual && cap.type === 'recaptcha_v3' && !opts.action && this.onlyType !== 'recaptcha_v3') continue;
      // The same widget, asked for in this tab on this host and not answered yet (its document went away meanwhile):
      // that solve lands here when it answers (carry), so none is asked twice.
      if (ck && !carried && this.inflight.has(ck)) continue;
      this.busy.add(key);
      try { results.push(carried ? await this.land(sessionId, cap, key, carried) : await this.work(sessionId, cap, key, opts)); }
      finally { this.busy.delete(key); this.asking.delete(key); this.preempted.delete(key); }
    }
    return results;
  }

  /** The wait rung's length for a type: the config's (DEFAULT_WAIT), and for a Turnstile widget where the click is on,
   *  at least the click-first window (wait.turnstile_click): its checkbox gets the free click before a billed solve. */
  waitFor(type) {
    const w = this.wait[type] ?? 0;
    return this.click && type === 'turnstile' ? Math.max(w, this.wait.turnstile_click ?? 0) : w;
  }

  /** Marks a CAPTCHA worked on in the document it was found in (not in the one a reload made). */
  markDone(sessionId, key, nav) {
    const t = this.targets.get(sessionId);
    if (t && t.nav === nav) t.done.add(key);
  }

  /** Hard challenges on a site within HARD_WINDOW_MS, this one included. */
  countHard(site) {
    const now = Date.now();
    const list = (this.hard.get(site) || []).filter((at) => now - at < HARD_WINDOW_MS);
    list.push(now);
    this.hard.set(site, list);
    return list.length;
  }

  /**
   * Mode "auto": the verdict on a page target's top document, once per document. A block goes to
   * the control plane (once per host on each egress); a "reload" answer means the egress changed:
   * Chromium's connections are reset and the page is loaded again. True when it reloaded.
   */
  async judge(sessionId) {
    const t = this.targets.get(sessionId);
    if (!t || t.type !== 'page' || t.judged === t.nav || Date.now() - t.navAt < VERDICT_SETTLE_MS) return false;
    const nav = t.nav;
    const v = await readVerdict(this.c, sessionId);
    if (!v || this.targets.get(sessionId) !== t || t.nav !== nav) return false;
    // Only a web page has a host an egress reaches (not chrome://new-tab-page, about:blank, a PDF viewer).
    const host = /^https?:\/\//i.test(v.url) ? hostOf(v.url) : '';
    if (!host || v.challenge) { t.judged = nav; return false; }
    const on = t.navAt >= this.changedAt ? this.egress : this.prevEgress;
    if (!v.signal) {
      // Loaded: complete, or interactive with no block 4 s after it committed (a store whose
      // requests never end stays interactive: walmart.com and bestbuy.com from the exit).
      if (v.ready !== 'complete' && !(v.ready === 'interactive' && Date.now() - t.navAt >= EMPTY_AFTER_MS)) return false;
      t.judged = nav;
      if (on === 'direct') { this.directOk.delete(host); this.directOk.add(host); if (this.directOk.size > DIRECT_OK_MAX) this.directOk.delete(this.directOk.values().next().value); }
      const was = this.changed.get(host);
      if (was !== undefined) {
        this.changed.delete(host);
        this.reportWorked({ url: v.url, ...(was ? { signal: was } : {}) }).catch((e) => this.log('auto: worked not sent:', e.message));
      } else if (on === 'residential') {
        // The control plane decides which loads count (a host moved for counts until confirmed).
        await this.cleanLoad(host);
      }
      return false;
    }
    if (v.signal === 'empty' && Date.now() - t.navAt < EMPTY_AFTER_MS) return false;
    t.judged = nav;
    const key = `${host}|${on}`;
    if (!this.reportBlock || (this.asked.get(key) || 0) >= REPORTS_PER_HOST || (t.changes || 0) >= CHANGES_PER_TAB) return false;
    this.asked.set(key, (this.asked.get(key) || 0) + 1);
    this.directOk.delete(host);
    if (on === 'direct') this.blockedDirect.add(host);
    const ans = await this.reportBlock({ url: v.url, signal: v.signal, status: v.status, egress: on, direct_ok: [...this.directOk] })
      .catch((e) => ({ action: 'none', code: 'egress_unreachable', error: e.message }));
    this.log(`auto: ${host} ${v.signal} on ${on}:`, ans && ans.action === 'reload' ? `now ${ans.egress}${ans.changed === false ? ' (already)' : ''}` : `kept (${ans && ans.code})`);
    // The control plane's answer always says the browser's egress now: an agent that missed a change
    // (it restarted, another tab's report moved it) takes it from there.
    if (ans && (ans.egress === 'direct' || ans.egress === 'residential')) this.learn(ans.egress);
    if (!ans || ans.action !== 'reload') return false;
    if (ans.changed) t.changes = (t.changes || 0) + 1;
    if (ans.changed && ans.reset) this.changed.set(host, v.signal);
    if (ans.reset) await this.reset();
    // The site's anti-bot token for the old address goes with it.
    const dropped = await dropAntiBotCookies(this.c, sessionId, v.url);
    if (dropped) this.log(`auto: ${host}: ${dropped} bot-management cookie(s) of the old egress dropped`);
    const again = retryUrl(v.url);
    if (again) await this.c.send('Page.navigate', { url: again }, sessionId).catch(() => {});
    else await this.c.send('Page.reload', { ignoreCache: false }, sessionId).catch(() => {});
    return true;
  }

  /**
   * First-page block recovery: the class of a page target's top document (classifyBlock), acted on
   * once per document. True when it loaded the page again (the look ends there). A switch is asked
   * at most once per site and a 429 is waited out at most once per site; the control plane also caps
   * a browser's exit moves (browsers.captcha_max_exit_moves_per_browser).
   */
  async recoverPage(sessionId) {
    const t = this.targets.get(sessionId);
    if (!t || t.type !== 'page' || t.recovered === t.nav || Date.now() - t.navAt < VERDICT_SETTLE_MS) return false;
    const nav = t.nav;
    const facts = await readFacts(this.c, sessionId);
    if (!facts || this.targets.get(sessionId) !== t || t.nav !== nav) return false;
    const host = /^https?:\/\//i.test(facts.url) ? hostOf(facts.url) : '';
    if (!host) { t.recovered = nav; return false; }
    const site = siteOf(facts.url);
    if (!this.firstSite) this.firstSite = site;
    // The response the agent saw for this very document (a later navigation's may have come in).
    const doc = t.doc && t.doc.loaderId === t.loaderId ? t.doc : null;
    const px = { px: this.recoverSwitches > 1 || this.recoverPx, cf: this.recoverCf };
    // PerimeterX's first-party page config counts as its own only where the org has browserBlockPerimeterX: the ladder
    // alone reads the page as it did.
    if (this.recoverPx && facts.pxConfig && !facts.px) facts.px = true;
    let c = classifyBlock(doc, facts, px);
    if (c && c.signal.startsWith('datadome_')) {
      const fr = await dataDomeFrame(this.c, t.targetId);
      if (fr) c = classifyBlock(doc, { ...facts, dd: { ...(facts.dd || {}), frame: fr.frame, t: fr.t || (facts.dd && facts.dd.t) || null } }, px);
    }
    const was = this.recovering.get(host);
    if (!c) {
      // Loaded (complete, or interactive a while after it committed): the page after a switch passed.
      if (facts.ready !== 'complete' && Date.now() - t.navAt < EMPTY_AFTER_MS) return false;
      t.recovered = nav;
      if (was) { this.recovering.delete(host); this.reportRecoverResult({ url: facts.url, ok: true }).catch((e) => this.log('recover: result not sent:', e.message)); }
      return false;
    }
    // DataDome's device check: it may clear by itself (the page then navigates).
    if (c.action === 'wait' && Date.now() - t.navAt < RECOVER_DD_WAIT_MS) return false;
    // DataDome's CAPTCHA goes to the slide rung first, where it is on and DataDome's own frame is under the page (a
    // first-party CAPTCHA host, or an in-process frame, never is): the switch once the rung is done with the site.
    if (c.signal === 'datadome_challenge' && this.slidePending(sessionId, t, facts, site)) return false;
    // A device-check ban of a non-Linux browser goes to the platform rung first, where it is on (its switch, then the
    // page again); a ban after that, or one at the first request (the exit's), is recovery's.
    if (c.signal === 'datadome_banned' && this.platformFirst(host, t)) return false;
    // Cloudflare's challenge on the page after a switch: the CAPTCHA ladder's, and no refusal of the new exit. The
    // result waits for the page after it (passed: reported ok; refused: reported as such).
    if (was && c.signal === 'cloudflare_challenge' && this.recoverCf) { t.recovered = nav; return false; }
    t.recovered = nav;
    if (was && c.action !== 'retry') {
      // Blocked again after the switch: the route did not pass, and is reported so before any next rung (the
      // exit ladder's; without it no second switch for the site).
      this.recovering.delete(host);
      await this.reportRecoverResult({ url: facts.url, ok: false }).catch((e) => this.log('recover: result not sent:', e.message));
    }
    if (c.action === 'retry') return this.retryAfterSolve(sessionId, t, nav, site, c);
    // A challenge the CAPTCHA ladder works on. DataDome's is not among the types solved here (and a
    // managed exit is never given to the solver): the switch is the rung left for it.
    if (c.action === 'solver' && !c.signal.startsWith('datadome_')) return false;
    return this.switchExit(sessionId, t, facts, doc, site, host, c);
  }

  /** A 429 right after a solve on the site: Retry-After on the same exit, then the solved page again, once. */
  async retryAfterSolve(sessionId, t, nav, site, c) {
    const solved = this.solvedAt.get(site);
    if (!solved || Date.now() - solved.at > RETRY_AFTER_SOLVE_MS || this.retried.has(site)) return false;
    const waitMs = Math.max(RETRY_MIN_MS, c.retryAfterMs || 0);
    if (waitMs > RETRY_MAX_MS) { this.log(`recover: ${site} rate-limited; Retry-After ${Math.round(waitMs / 1000)} s is past the wait, the page is left`); return false; }
    this.retried.add(site);
    // The solve passed; the exit's rate did not. Another solve would spend and meet the same rate.
    this.rateHeld.set(site, Date.now() + RATE_HOLD_MS);
    this.log(`recover: ${site} rate-limited right after a solve: the page again in ${waitMs} ms on the same exit`);
    await sleep(waitMs);
    if (this.targets.get(sessionId) !== t || t.nav !== nav) return false; // the page moved on meanwhile
    await this.c.send('Page.navigate', { url: solved.url }, sessionId).catch(() => {});
    return true;
  }

  /** The exit itself refused: a switch, asked of the control plane, then the page again. One per site, or with the
   *  exit ladder up to recoverSwitches while the switches' own time stays inside recoverBudgetMs. */
  async switchExit(sessionId, t, facts, doc, site, host, c) {
    if (!this.reportRecover) return false;
    const ladder = this.recoverSwitches > 1;
    const s = this.switched.get(site) || { n: 0, spent: 0 };
    if (s.n >= this.recoverSwitches || (s.n && s.spent >= this.recoverBudgetMs)) return false;
    this.switched.set(site, s);
    // A whole-browser switch only for the browser's first site: a clearance another site gave the
    // old exit would not survive it. Elsewhere only the host itself may move (direct).
    const whole = site === this.firstSite;
    let ans = null;
    for (;;) {
      s.n++;
      const body = { url: facts.url, signal: c.signal, status: (doc && doc.status) || facts.status || 0, whole,
        ...(ladder ? { attempt: s.n, budget_ms: Math.max(0, Math.round(this.recoverBudgetMs - s.spent)) } : {}) };
      const ask = () => this.reportRecover(body).catch((e) => ({ action: 'none', code: 'recover_unreachable', error: e.message }));
      const t0 = Date.now();
      let waited = 0;
      ans = await ask();
      // The switch's own push re-registers the sandbox's egress proxy, which ends every connection through
      // it: this very call among them, after the control plane made the switch (Dev 2026-12-07: every switch
      // made, every answer lost, the page left blocked). Asked again once the push is in, the control plane
      // answers the switch it made for this host (this rung), without making another. The ladder's budget
      // counts both calls (the cut one carried the race), not the wait between them.
      if (!ans || !ans.action || ans.code === 'recover_unreachable') {
        await sleep(RECOVER_ASK_AGAIN_MS);
        waited = RECOVER_ASK_AGAIN_MS;
        ans = await ask();
      }
      s.spent += Math.max(0, Date.now() - t0 - waited);
      this.log(`recover: ${host} ${c.signal}${c.t ? ` (t=${c.t})` : ''}${ladder ? ` [exit ${s.n} of ${this.recoverSwitches}, ${Math.round(s.spent)} ms]` : ''}:`,
        ans && ans.action === 'reload' ? `switched (${ans.route}${ans.exit_ip ? ` ${ans.exit_ip}` : ''})` : `kept (${ans && ans.code})`);
      if (ans && ans.action === 'reload') break;
      // A rung that found no exit: the ladder's next, at once, within its bounds.
      if (!ladder || !ans || ans.code !== 'no_matching_exit' || s.n >= this.recoverSwitches || s.spent >= this.recoverBudgetMs) return false;
    }
    this.recovering.set(host, c.signal);
    const dropped = await dropAntiBotCookies(this.c, sessionId, facts.url);
    if (dropped) this.log(`recover: ${host}: ${dropped} bot-management cookie(s) of the old exit dropped`);
    const again = retryUrl(facts.url);
    if (again) await this.c.send('Page.navigate', { url: again }, sessionId).catch(() => {});
    else await this.c.send('Page.reload', { ignoreCache: false }, sessionId).catch(() => {});
    return true;
  }

  /** The browser's egress as the control plane says it is now. */
  learn(egress) {
    if (egress === this.egress) return;
    this.prevEgress = this.egress;
    this.egress = egress;
    this.changedAt = Date.now();
    this.cleanOnExit = [];
  }

  /** On the exit, every STATE_EVERY_MS: the control plane's egress now. A browser past its residential
   *  budget was taken back to the datacenter address there; its connections are then ended. */
  async checkEgress() {
    if (this.egress !== 'residential' || !this.readEgress) return;
    const now = await this.readEgress().catch(() => null);
    if (now !== 'direct') return;
    this.learn('direct');
    this.log('auto: back on the datacenter address (the control plane says so)');
    await this.reset();
  }

  /** Ends Chromium's web connections after a whole-browser move, at most once per RESET_EVERY_MS. */
  async reset() {
    if (Date.now() - this.lastReset < RESET_EVERY_MS) { this.log('auto: connection reset skipped (one ran under 15 s ago)'); return; }
    this.lastReset = Date.now();
    await this.resetSockets().catch((e) => this.log('auto: connection reset failed:', e.message));
  }

  /** A clean load on the exit of a host that was never blocked on the datacenter address here: enough
   *  of them, and the control plane may take the browser back to the datacenter address. */
  async cleanLoad(host) {
    if (!this.reportCleanFn) return;
    this.cleanOnExit.push(host);
    if (this.cleanOnExit.length < CLEAN_TO_ASK) return;
    const hosts = this.cleanOnExit.splice(0);
    const ans = await this.reportCleanFn({ hosts }).catch((e) => ({ action: 'none', code: 'egress_unreachable', error: e.message }));
    if (ans && (ans.egress === 'direct' || ans.egress === 'residential')) this.learn(ans.egress);
    if (ans && ans.action === 'reload' && ans.reset) {
      this.log('auto: back on the datacenter address after', hosts.length, 'clean loads on the exit');
      await this.reset();
    }
  }

  /** Rung (d), once per site: 'moved' when the control plane moved the browser to another exit,
   *  'advise' when moves are off for it (off by default; never for a saved profile's browser),
   *  false otherwise (already asked for this site, manual, a move that found no exit). */
  async tryMove(cap, view) {
    const site = siteOf(cap.url);
    if (!this.auto || !this.moveExit || this.moved.has(site)) return false;
    this.moved.add(site);
    const ans = await this.moveExit({ type: cap.type, url: cap.url }).catch((e) => ({ moved: false, code: 'exit_move_failed', error: e.message }));
    this.hard.delete(site);
    this.log('captcha exit move:', ans && ans.moved ? 'moved' : `kept (${ans && ans.code})`);
    if (ans && ans.moved) { this.report({ event: 'captcha.exit_moved', ...view, tries: ans.tries, ms: ans.ms }); return 'moved'; }
    return ans && (ans.code === 'exit_move_off' || ans.code === 'exit_move_profile') ? 'advise' : false;
  }

  /** The advice in place of a move: the client starts a new browser on another exit. */
  advise(view, t0) {
    const r = { ...view, outcome: 'failed', code: 'captcha_repeats', ms: Date.now() - t0 };
    this.report({ event: 'captcha.failed', ...r, reason: 'the site keeps challenging this browser\'s exit: start a new browser on another exit' });
    return r;
  }

  /** The site rejects this exit and none other is coming: leave it alone for a while. */
  hold(cap, view, t0, extra) {
    this.held.set(siteOf(cap.url), Date.now() + REPEAT_HOLD_MS);
    const r = { ...view, outcome: 'failed', code: 'captcha_repeats', ms: Date.now() - t0, ...extra };
    this.report({ event: 'captcha.failed', ...r, reason: 'the site keeps rejecting this browser\'s exit: start a new browser on another exit; this site is left alone for 10 minutes' });
    return r;
  }

  /** The challenge frame under a page target (an out-of-process frame on Cloudflare's challenge platform) with
   *  its checkbox showing: { session, targetId, checkbox } (the checkbox's backend node), or null. */
  async challengeBox(sessionId) {
    for (const [fs, f] of this.targets) {
      if (f.type !== 'iframe' || f.parent !== sessionId) continue;
      if (!await this.challengeFrameNow(f.targetId)) continue;
      const doc = await this.c.send('DOM.getDocument', { depth: -1, pierce: true }, fs).catch(() => null);
      const box = doc && doc.root ? checkboxOf(doc.root) : null;
      await this.c.send('DOM.disable', {}, fs).catch(() => {});
      if (box) return { session: fs, targetId: f.targetId, checkbox: box.backendNodeId };
    }
    return null;
  }

  /** Whether a frame is on Cloudflare's challenge platform now (its URL read now, not at its attach). */
  async challengeFrameNow(targetId) {
    const info = await this.c.send('Target.getTargetInfo', { targetId }).catch(() => null);
    return !!info && this.challengeFrame.test((info.targetInfo && info.targetInfo.url) || '');
  }

  /** A click's slot within the hour's budget (the browser's, the site's), taken now; null when there is none. */
  takeClick(site) {
    const now = Date.now();
    this.clicks = this.clicks.filter((c) => now - c.t < 3_600_000);
    if (this.clicks.length >= CLICK_HOUR || this.clicks.filter((c) => c.site === site).length >= CLICK_SITE_HOUR) return null;
    const slot = { t: now, site };
    this.clicks.push(slot);
    return slot;
  }

  /**
   * The click rung (b2) on one challenge page: its checkbox clicked once it shows (CLICK_AFTER_MS after the
   * detection at t0 at the soonest), at most CLICKS_PER_PAGE times CLICK_SETTLE_MS apart, while the hour's budget
   * allows and no person has the browser, until the page goes ({ passed: true }) or CLICK_WINDOW_MS from t0 (and
   * the last click's settle) ends it. { passed, clicks }.
   */
  async clickRung(sessionId, cap, t0) {
    const site = siteOf(cap.url);
    let clicks = 0, last = 0;
    for (;;) {
      if (this.stopped || !this.targets.has(sessionId)) return { passed: false, clicks };
      if (await challengeGone(this.c, sessionId)) return { passed: true, clicks };
      const now = Date.now();
      if (last && now - last < CLICK_SETTLE_MS) { await sleep(1000); continue; }
      if (clicks >= CLICKS_PER_PAGE || now - t0 >= CLICK_WINDOW_MS) {
        this.log(`captcha click on ${hostOf(cap.url)}: still challenged after ${clicks} click(s)${clicks ? '' : ' (no checkbox showed)'}`);
        return { passed: false, clicks };
      }
      const box = now - t0 >= CLICK_AFTER_MS && !held(now, this.holdFile) ? await this.challengeBox(sessionId) : null;
      if (!box) { await sleep(1000); continue; }
      const slot = this.takeClick(site);
      if (!slot) { this.log(`captcha click on ${hostOf(cap.url)}: the hour's clicks are used up`); return { passed: false, clicks }; }
      // One press at a time in the whole browser: one pointer, whatever tabs and windows are challenged.
      const r = await this.oneAtATime(() => this.press(sessionId, box).catch((e) => ({ ok: false, why: e.message })));
      this.log(`captcha click on ${hostOf(cap.url)}: ${r.ok ? `clicked (${r.via})` : `none (${r.why})`}`);
      if (!r.ok) {
        this.clicks = this.clicks.filter((c) => c !== slot);
        if (r.stop) return { passed: false, clicks };
        await sleep(1000);
        continue;
      }
      clicks++;
      last = Date.now();
    }
  }

  /**
   * Click-first for a Turnstile widget (where the click is on): its checkbox, clicked as a person clicks it, once it shows
   * within the widget's wait (from WIDGET_CLICK_AFTER_MS after the detection at t0), at most CLICKS_PER_PAGE clicks
   * CLICK_SETTLE_MS apart. A checkbox not shown by the wait's end: no click, the solver as before. A pass is the widget's
   * token in the page (or the widget gone: the page moved on), read twice. The hour's budget and a handoff's hold apply
   * as on a challenge page. { passed, clicks }.
   */
  async clickWidget(sessionId, cap, t0, taken = () => false) {
    const site = siteOf(cap.url), waitMs = this.waitFor(cap.type);
    let clicks = 0, last = 0;
    const gone = async () => {
      if (await this.stillOpen(sessionId, cap)) return false;
      await sleep(GONE_GAP_MS / 2);
      return !await this.stillOpen(sessionId, cap);
    };
    for (;;) {
      // `taken`: a carried token went into this widget meanwhile (land): nothing more to click.
      if (this.stopped || !this.targets.has(sessionId) || taken()) return { passed: false, clicks };
      // The wait is over and no checkbox showed in it: the solver now (the wait has just looked for a pass).
      if (!clicks && Date.now() - t0 >= waitMs) return { passed: false, clicks };
      if (await gone()) return { passed: true, clicks };
      const now = Date.now();
      if (last && now - last < CLICK_SETTLE_MS) { await sleep(300); continue; }
      if (clicks >= CLICKS_PER_PAGE) return { passed: false, clicks };
      const box = now - t0 >= WIDGET_CLICK_AFTER_MS && !held(now, this.holdFile) ? await this.challengeBox(sessionId) : null;
      if (!box) { await sleep(300); continue; }
      const slot = this.takeClick(site);
      if (!slot) { this.log(`captcha click on ${hostOf(cap.url)}: the hour's clicks are used up`); return { passed: false, clicks }; }
      const r = await this.oneAtATime(() => this.press(sessionId, box, { refocus: true }).catch((e) => ({ ok: false, why: e.message })));
      this.log(`captcha click on ${hostOf(cap.url)} (${cap.type}): ${r.ok ? `clicked (${r.via})` : `none (${r.why})`}`);
      if (!r.ok) {
        this.clicks = this.clicks.filter((c) => c !== slot);
        if (r.stop) return { passed: false, clicks };
        await sleep(500);
        continue;
      }
      clicks++;
      last = Date.now();
    }
  }

  /** Runs fn once no other press of this browser is under way. */
  oneAtATime(fn) {
    const run = (this.pressing || Promise.resolve()).then(fn, fn);
    this.pressing = run.then(() => {}, () => {});
    return run;
  }

  /** Whether the platform rung may still switch for `host` (recovery leaves a device-check ban to it). */
  platformFirst(host, t) {
    return this.platformAuto && this.platform !== 'linux' && !!this.platformAlt.linux && !this.platformSwitched.has(host)
      && this.platformSwitches < PLATFORM_SWITCHES && t.ddCheck === t.nav && t.platDone !== t.nav;
  }

  /**
   * The platform rung on one page target: a host remembered for another platform, or a page that refuses this one
   * (platformSignal), gets the switch and the page again; the page after a switch is reported once it settles. True when
   * it loaded the page again (the look ends there).
   */
  async platformRung(sessionId) {
    const t = this.targets.get(sessionId);
    if (!t || t.type !== 'page' || t.platBusy) return false;
    const url = t.url || '';
    if (!/^https?:\/\//i.test(url)) { t.platDone = t.nav; return false; }
    const host = hostOf(url), nav = t.nav;
    const sw = this.platformSwitched.get(host);
    // The page after a switch: refused the same way again (DataDome's ban, Cloudflare's block), or not within
    // PLATFORM_SETTLE_MS (a challenge left, DataDome's slider, is the CAPTCHA ladder's and counts as passed here).
    if (sw && sw.pending && nav !== sw.nav) {
      const f = await readFacts(this.c, sessionId);
      if (!f || this.targets.get(sessionId) !== t || t.nav !== nav) return false;
      const refused = refusedAgain(f, this.ddFrames(sessionId, SLIDE_PATH, t.navAt));
      if (!refused && Date.now() - t.navAt < PLATFORM_SETTLE_MS) return false;
      const ok = !refused;
      sw.pending = false;
      t.platDone = nav;
      if (ok) this.platformHosts.set(host, sw.to);
      this.log(`platform on ${host}: ${sw.to} ${ok ? 'passed' : 'still refused'} after ${sw.signal}`);
      this.reportPlatform({ url: f.url, platform: sw.to, ok, signal: sw.signal }).catch((e) => this.log('platform: result not sent:', e.message));
      return false;
    }
    if (t.platDone === nav) return false;
    const can = (want) => want !== this.platform && !!this.platformAlt[want] && !sw && this.platformSwitches < PLATFORM_SWITCHES;
    // A host the org's browsers passed on another platform: that platform at once.
    const remembered = this.platformHosts.get(host);
    if (remembered && can(remembered) && Date.now() - t.navAt >= VERDICT_SETTLE_MS) return this.switchPlatform(sessionId, t, host, remembered, 'remembered');
    // A page that refuses this platform. Cheap first: a non-Linux browser only once DataDome's frame is there; a Linux
    // one reads its page once, after it settled.
    const frames = this.ddFrames(sessionId, SLIDE_PATH, t.navAt);
    if (this.platform !== 'linux' && !frames.length) { if (Date.now() - t.navAt > PLATFORM_SETTLE_MS + RECOVER_DD_WAIT_MS) t.platDone = nav; return false; }
    if (this.platform === 'linux' && Date.now() - t.navAt < VERDICT_SETTLE_MS) return false;
    const facts = await readFacts(this.c, sessionId);
    if (!facts || this.targets.get(sessionId) !== t || t.nav !== nav) return false;
    if (this.platform === 'linux' && facts.ready !== 'loading') t.platDone = nav;
    const sig = platformSignal({ facts, frames, sawCheck: t.ddCheck === nav, platform: this.platform });
    // Nothing this rung does for the page (no refusal it reads once settled, or one it cannot switch for): the page is
    // recovery's now.
    if (!sig) { if (Date.now() - t.navAt > PLATFORM_SETTLE_MS + RECOVER_DD_WAIT_MS) t.platDone = nav; return false; }
    if (!can(sig.want)) { t.platDone = nav; return false; }
    return this.switchPlatform(sessionId, t, host, sig.want, sig.signal);
  }

  /** DataDome's device check ran under a page's document now (its /interstitial/ frame on DataDome's host, a frame of
   *  that document): the platform rung reads a ban after it as the device check's. */
  ddCheckSeen(s) {
    const pg = this.platformAuto && s.type === 'iframe' && s.parent ? this.targets.get(s.parent) : null;
    if (pg && pg.nav === s.pageNav && ddCheckFrame(s.frameUrl || '', pg.url || '')) pg.ddCheck = pg.nav;
  }

  /** The rung's switches and their hosts, for an agent started again (platformStateFile). */
  keepPlatformState() {
    if (!this.platformStateFile) return;
    const hosts = Object.fromEntries([...this.platformSwitched].map(([h, x]) => [h, x.to]));
    try { fs.writeFileSync(`${this.platformStateFile}.new`, JSON.stringify({ switches: this.platformSwitches, hosts, alt: this.platformAlt }), { mode: 0o600 }); fs.renameSync(`${this.platformStateFile}.new`, this.platformStateFile); } catch (e) { this.log('platform: state not kept:', e.message); }
  }

  /** The switch for one host: the other identity on (applyPlatform), the old exit's bot-management cookies of the page
   *  dropped, then the page again. True when it loaded the page again. */
  async switchPlatform(sessionId, t, host, want, signal) {
    t.platBusy = true;
    try {
      if (held(Date.now(), this.holdFile)) return false;
      const fp = this.readFp();
      if (!fp) { this.log(`platform on ${host}: no fingerprint to switch`); t.platDone = t.nav; return false; }
      const from = this.platform, nonce = `pl${Date.now().toString(36)}${Math.floor(this.rnd() * 1e6).toString(36)}`;
      const next = withIdentity(fp, this.platformAlt[want]);
      const ok = await this.applyPlatform(next, nonce).catch(() => false);
      if (!ok) { this.log(`platform on ${host}: the switch to ${want} did not go on`); t.platDone = t.nav; return false; }
      this.platformAlt[from] = identityOf(fp);
      this.platform = want;
      this.platformSwitches++;
      this.platformSwitched.set(host, { from, to: want, nav: t.nav, signal, pending: true });
      // The refused document is done with: nothing else acts on it while the page loads again (recovery would read
      // its ban before the new document commits and switch the exit too).
      t.platDone = t.nav; t.recovered = t.nav;
      this.keepPlatformState();
      this.log(`platform on ${host}: ${from} -> ${want} (${signal})`);
      const url = t.url;
      const dropped = await dropAntiBotCookies(this.c, sessionId, url);
      if (dropped) this.log(`platform on ${host}: ${dropped} bot-management cookie(s) dropped`);
      const again = retryUrl(url);
      if (again) await this.c.send('Page.navigate', { url: again }, sessionId).catch(() => {});
      else await this.c.send('Page.reload', { ignoreCache: false }, sessionId).catch(() => {});
      return true;
    } finally { t.platBusy = false; }
  }

  /** A slide's slot within the hour's budget (the browser's, the site's), taken now; null when there is none. */
  takeSlide(site) {
    const now = Date.now();
    this.slides = this.slides.filter((x) => now - x.t < 3_600_000);
    if (this.slides.length >= SLIDE_HOUR || this.slides.filter((x) => x.site === site).length >= SLIDE_SITE_HOUR) return null;
    const slot = { t: now, site };
    this.slides.push(slot);
    return slot;
  }

  /** The frames under a page target on DataDome's CAPTCHA path, by the URL each frame's own navigations gave it (no
   *  CDP call: a page without such a frame costs a look at this agent's own list): [{ session, targetId, url }]. The URL
   *  is read again from Chromium before the press (slideBlocked). */
  ddFrames(sessionId, path = SLIDE_PATH, since = 0) {
    const out = [];
    for (const [fs, f] of this.targets) {
      // `since`: only frames attached from then on (a page's document: a frame of the one before can linger a moment).
      if (f.type !== 'iframe' || f.parent !== sessionId || f.navAt < since) continue;
      const url = f.frameUrl !== undefined ? f.frameUrl : f.url || '';
      let u; try { u = new URL(url); } catch { continue; }
      if (path.test(u.pathname)) out.push({ session: fs, targetId: f.targetId, url });
    }
    return out;
  }

  /** Whether recovery should leave a DataDome CAPTCHA to the slide rung for now: the rung is on and not done with the
   *  site, and DataDome's own frame (its device check or its CAPTCHA, on the host the page names) is under the page,
   *  within the device check's wait and the slider's show from the page's start. */
  slidePending(sessionId, t, facts, site) {
    if (!this.slide || !this.solving || this.slid.has(site) || !facts || !facts.dd || !facts.dd.host) return false;
    if (Date.now() - t.navAt > RECOVER_DD_WAIT_MS + SLIDE_SHOW_MS) return false;
    return this.ddFrames(sessionId, DD_FRAME_PATH).some((f) => slideFrameOf(f.url, facts.dd.host, facts.url, DD_FRAME_PATH));
  }

  /**
   * The slide rung on one page target: its top document DataDome's block (a status of 400 or more and its `dd`), a
   * frame of it showing DataDome's slider on the host the `dd` names, dragged once. True when it dragged (the look ends
   * there: the page loads again on a pass). A page it cannot slide (banned, a picture, no slider in SLIDE_SHOW_MS, the
   * hour's budget used) is left, and its site with it (this.slid): recovery may switch then.
   */
  async slideRung(sessionId) {
    const t = this.targets.get(sessionId);
    if (!t || t.type !== 'page' || t.slideDone === t.nav || t.sliding) return false;
    const frames = this.ddFrames(sessionId);
    if (!frames.length) return false;
    // One look at a time per page: a tick an event scheduled meanwhile does not start a second drag.
    t.sliding = true;
    try { return await this.slideLook(sessionId, t, frames); } finally { t.sliding = false; }
  }

  async slideLook(sessionId, t, frames) {
    const nav = t.nav;
    const facts = await readFacts(this.c, sessionId);
    if (!facts || this.targets.get(sessionId) !== t || t.nav !== nav) return false;
    const site = siteOf(facts.url), host = hostOf(facts.url);
    const leave = (why) => { t.slideDone = nav; this.slid.add(site); this.log(`captcha slide on ${host}: ${why}`); return false; };
    const ddHost = facts.status >= 400 && facts.dd ? facts.dd.host : null;
    if (!ddHost) return leave('the page is not DataDome\'s block (no status of 400 or more with its host named)');
    const frame = frames.find((f) => slideFrameOf(f.url, ddHost, facts.url));
    if (!frame) return leave('no CAPTCHA frame on DataDome\'s own host the page names');
    if (slideFrameOf(frame.url, ddHost, facts.url).t === 'bv') return leave('the visitor is banned (t=bv): nothing to slide');
    if ((this.slideHeld.get(site) || 0) > Date.now()) return leave('DataDome rejected a slide on this site in the last 10 minutes');
    if (t.slideSeen === undefined || t.slideSeen.nav !== nav) t.slideSeen = { nav, at: Date.now(), shown: 0 };
    const doc = await this.c.send('DOM.getDocument', { depth: -1, pierce: true }, frame.session).catch(() => null);
    const ui = doc && doc.root ? sliderOf(doc.root) : null;
    await this.c.send('DOM.disable', {}, frame.session).catch(() => {});
    if (!ui) return Date.now() - t.slideSeen.at > SLIDE_SHOW_MS ? leave(`no slider showed in ${SLIDE_SHOW_MS} ms`) : false;
    if (ui.puzzle) return leave('a picture puzzle, which is not slid here');
    if (!t.slideSeen.shown) { t.slideSeen.shown = Date.now(); this.report({ event: 'captcha.detected', type: 'datadome', url: facts.url }); }
    if (Date.now() - t.slideSeen.shown < SLIDE_READ_MS || held(Date.now(), this.holdFile)) return false;
    const slot = this.takeSlide(site);
    if (!slot) return leave('the hour\'s slides are used up');
    t.slideDone = nav;
    const t0 = Date.now();
    const frameOk = (url) => !!slideFrameOf(url, ddHost, facts.url);
    const r = await this.oneAtATime(() => this.drag(sessionId, frame, ui, frameOk).catch((e) => ({ ok: false, why: e.message })));
    if (!r.ok) {
      // A press that went counts against the hour, whatever followed it.
      if (!r.pressed) this.slides = this.slides.filter((x) => x !== slot);
      // Not dragged (in the back, no box yet): the next look may try again, SLIDE_TRIES times a page; covered, or the
      // frame gone: the page is left (stop).
      const tries = (t.slideTries && t.slideTries.nav === nav ? t.slideTries.n : 0) + 1;
      t.slideTries = { nav, n: tries };
      if (r.stop || r.pressed || tries >= SLIDE_TRIES) return leave(`none (${r.why})`);
      t.slideDone = -1;
      this.log(`captcha slide on ${host}: none yet (${r.why})`);
      return false;
    }
    this.slid.add(site);
    const passed = await this.slidePassed(sessionId, t, nav);
    const view = { type: 'datadome', url: facts.url, ms: Date.now() - t0 };
    this.log(`captcha slide on ${host}: ${passed ? 'passed' : 'rejected'} (${r.dx} px, ${Date.now() - t0} ms)`);
    if (passed) {
      this.solvedAt.set(site, { at: Date.now(), url: facts.url });
      this.report({ event: 'captcha.solved', method: 'waited', rung: 'slide', ...view });
    } else {
      this.slideHeld.set(site, Date.now() + REPEAT_HOLD_MS);
      this.report({ event: 'captcha.failed', code: 'slide_rejected', ...view, reason: 'DataDome did not take the slide: the exit may be switched (first-page block recovery) or a new browser started on another exit' });
    }
    return true;
  }

  /** After a release: whether DataDome loaded the page again and the page it loaded is not its block, within SLIDE_SETTLE_MS. */
  async slidePassed(sessionId, t, nav) {
    const end = Date.now() + SLIDE_SETTLE_MS;
    while (Date.now() < end && !this.stopped) {
      await sleep(500);
      if (this.targets.get(sessionId) !== t) return false;
      if (t.nav === nav) continue;
      const f = await readFacts(this.c, sessionId);
      if (!f || f.ready === 'loading') continue;
      return !(f.status >= 400 && f.dd);
    }
    return false;
  }

  /**
   * One drag of DataDome's slider: the pointer comes to the handle along a human path on the page, then the press, the
   * drag onto the target and the release go to the frame's own session at points in it (the frame is DataDome's, so a
   * page cannot draw itself over the handle to take the press). The point must be the frame's on the page (a hit test,
   * twice a frame apart), the frame still on DataDome's CAPTCHA path before the press and before the release, the tab
   * in front and no person holding the browser. { ok, dx } or { ok: false, why, stop }.
   */
  async drag(sessionId, frame, ui, frameOk) {
    const c = this.c;
    let pressed = false, released = false, at = null;
    const frameNow = async () => {
      const info = await c.send('Target.getTargetInfo', { targetId: frame.targetId }).catch(() => null);
      return !!info && !!info.targetInfo && frameOk(info.targetInfo.url || '');
    };
    try {
      const owner = await c.send('DOM.getFrameOwner', { frameId: frame.targetId }, sessionId);
      await c.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: owner.backendNodeId }, sessionId).catch(() => {});
      const fb = boxOf(((await c.send('DOM.getBoxModel', { backendNodeId: owner.backendNodeId }, sessionId)) || {}).model, 'content');
      const hb = boxOf(((await c.send('DOM.getBoxModel', { backendNodeId: ui.handle }, frame.session)) || {}).model);
      const tb = boxOf(((await c.send('DOM.getBoxModel', { backendNodeId: ui.target }, frame.session)) || {}).model);
      if (!fb || !hb || !tb || hb.w < 8 || tb.x <= hb.x) return { ok: false, why: 'no slider box' };
      const tree = await c.send('Page.getFrameTree', {}, sessionId);
      const world = (await c.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: WORLD, grantUniveralAccess: false }, sessionId)).executionContextId;
      const vis = await c.send('Runtime.evaluate', { expression: 'document.visibilityState', contextId: world, returnByValue: true, silent: true }, sessionId).catch(() => null);
      if (!vis || !vis.result || vis.result.value !== 'visible') return { ok: false, why: 'the tab is not in front' };
      // In the frame: a whole pixel near the handle's middle, and the same height over the target's left half.
      const from = { x: Math.round(hb.x + hb.w * (0.35 + this.rnd() * 0.3)), y: Math.round(hb.y + hb.h * (0.35 + this.rnd() * 0.3)) };
      const to = { x: Math.round(from.x + (tb.x - hb.x) + (this.rnd() - 0.5) * 4), y: from.y + Math.round((this.rnd() - 0.5) * 4) };
      const onPage = { x: fb.x + from.x, y: fb.y + from.y };
      const vp = ((await c.send('Page.getLayoutMetrics', {}, sessionId)) || {}).cssVisualViewport || { clientWidth: 1280, clientHeight: 720 };
      if (onPage.x < 0 || onPage.y < 0 || onPage.x >= vp.clientWidth || fb.y + to.y >= vp.clientHeight || fb.x + to.x >= vp.clientWidth) return { ok: false, why: 'the slider is outside the viewport', stop: true };
      const start = this.pointer.get(sessionId) || startPoint(onPage, fb, vp, this.rnd);
      for (const p of path(start, onPage, hb.w, this.rnd)) {
        await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y, button: 'none', buttons: 0 }, sessionId);
        this.pointer.set(sessionId, { x: p.x, y: p.y });
        await sleep(p.dt);
      }
      await sleep(90 + this.rnd() * 220);
      const why = await this.slideBlocked(sessionId, owner, onPage, frameNow);
      if (why) return { ok: false, why, stop: true };
      at = from;
      pressed = true;
      await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', buttons: 1, clickCount: 1, force: PRESS_FORCE }, frame.session);
      await sleep(80 + this.rnd() * 140);
      for (const p of dragPath(from, to, this.rnd)) {
        await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y, button: 'left', buttons: 1, force: PRESS_FORCE }, frame.session);
        at = p;
        await sleep(p.dt);
      }
      await sleep(70 + this.rnd() * 160);
      // The release goes where the press went, or nowhere: the frame must still be DataDome's CAPTCHA (the finally
      // below lets the button go at the press's own point, where the drag left it, when it is not).
      if (!await frameNow()) return { ok: false, why: 'the frame left DataDome\'s CAPTCHA during the drag', stop: true, pressed };
      released = true;
      await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: at.x, y: at.y, button: 'left', buttons: 0, clickCount: 1 }, frame.session);
      this.pointer.set(sessionId, { x: fb.x + at.x, y: fb.y + at.y });
      return { ok: true, dx: at.x - from.x, pressed };
    } catch (e) {
      return { ok: false, why: e.message, stop: pressed, pressed };
    } finally {
      // A button pressed is never left down: its frame's own session gets the release (a frame gone takes it nowhere).
      if (pressed && !released && at) await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: at.x, y: at.y, button: 'left', buttons: 0, clickCount: 1 }, frame.session).catch(() => {});
      await c.send('DOM.disable', {}, frame.session).catch(() => {});
      await c.send('DOM.disable', {}, sessionId).catch(() => {});
    }
  }

  /** Just before the press: why not, or null. The point on the page must be the frame's (twice, a frame apart), the
   *  frame still DataDome's CAPTCHA (its host and path, frameNow), and no person holding the browser. */
  async slideBlocked(sessionId, owner, onPage, frameNow) {
    const hits = async () => {
      const v = ((await this.c.send('Page.getLayoutMetrics', {}, sessionId)) || {}).cssLayoutViewport;
      if (!v) return false;
      const hit = await this.c.send('DOM.getNodeForLocation', { x: Math.round(onPage.x + v.pageX), y: Math.round(onPage.y + v.pageY), includeUserAgentShadowDOM: true, ignorePointerEventsNone: false }, sessionId).catch(() => null);
      return !!hit && hit.backendNodeId === owner.backendNodeId;
    };
    if (!await hits()) return 'covered';
    await sleep(17);
    if (!await hits()) return 'covered';
    if (!await frameNow()) return 'the frame left DataDome\'s CAPTCHA';
    if (held(Date.now(), this.holdFile)) return 'a person has the browser';
    return null;
  }

  /** One click on the checkbox: with the display's own pointer where there is one (headful), else with Chromium's
   *  input. { ok, via } or { ok: false, why, stop } (stop: no more tries on this page). */
  async press(sessionId, box, opts = {}) {
    const c = this.c;
    let focused = null;
    try {
      const owner = await c.send('DOM.getFrameOwner', { frameId: box.targetId }, sessionId);
      await c.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: owner.backendNodeId }, sessionId).catch(() => {});
      const fb = boxOf(((await c.send('DOM.getBoxModel', { backendNodeId: owner.backendNodeId }, sessionId)) || {}).model, 'content');
      const cb = boxOf(((await c.send('DOM.getBoxModel', { backendNodeId: box.checkbox }, box.session)) || {}).model);
      if (!fb || !cb || cb.w < 4) return { ok: false, why: 'no box' };
      // One whole pixel inside the checkbox: the point of the hit test and the press alike.
      const to = { x: Math.round(fb.x + cb.x + cb.w * (0.3 + this.rnd() * 0.4)), y: Math.round(fb.y + cb.y + cb.h * (0.3 + this.rnd() * 0.4)) };
      const tree = await c.send('Page.getFrameTree', {}, sessionId);
      const world = (await c.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: WORLD, grantUniveralAccess: false }, sessionId)).executionContextId;
      const ev = async (expression) => {
        const r = await c.send('Runtime.evaluate', { expression, contextId: world, returnByValue: true, silent: true }, sessionId);
        return r && r.result ? r.result.value : undefined;
      };
      // A tab in the background takes no input.
      if (await ev('document.visibilityState') !== 'visible') return { ok: false, why: 'the tab is not in front' };
      // A widget in a page someone may be typing into: the field with the focus gets it back after the click.
      if (opts.refocus) focused = ((await c.send('Runtime.evaluate', { expression: 'document.activeElement', contextId: world, silent: true }, sessionId).catch(() => null)) || {}).result || null;
      const at = { sessionId, box, owner, fb, cb, to, ev };
      let r = null;
      if (this.display && await this.hasX()) {
        r = await this.pressX(at).catch((e) => ({ ok: false, why: `display input: ${e.message}` }));
        if (!r.ok && !r.stop) { this.log(`captcha click: ${r.why}; Chromium input instead`); r = null; }
      }
      if (!r) r = await this.pressCdp(at);
      if (r.ok && focused && focused.objectId) {
        await sleep(120);
        await c.send('Runtime.callFunctionOn', { objectId: focused.objectId, functionDeclaration: REFOCUS, silent: true }, sessionId).catch(() => {});
      }
      return r;
    } finally {
      if (focused && focused.objectId) await c.send('Runtime.releaseObject', { objectId: focused.objectId }, sessionId).catch(() => {});
      await c.send('DOM.disable', {}, box.session).catch(() => {});
      await c.send('DOM.disable', {}, sessionId).catch(() => {});
    }
  }

  /** Every CAPTCHA of a target: what its documents show (scanTarget), and the Turnstile widgets only their frames show. */
  async scan(sessionId) {
    const found = await scanTarget(this.c, sessionId);
    return found.concat(await this.frameTurnstiles(sessionId, found));
  }

  /**
   * Turnstile widgets no DOM read shows (turnstile.render draws its frame into a closed shadow root): one per
   * challenge-platform frame attached under this target whose URL names a sitekey (TS_SITEKEY) not already found.
   * Hosted by the target's top document, where its response field is (TS_FILLED says whether it passed). Never on
   * Cloudflare's challenge page, whose own frame has the same shape.
   */
  async frameTurnstiles(sessionId, found) {
    if (found.some((x) => x.type === 'cloudflare_challenge')) return [];
    const keys = new Set(found.filter((x) => x.type === 'turnstile').map((x) => x.sitekey));
    const out = [];
    let top = null;
    for (const [, f] of this.targets) {
      if (f.type !== 'iframe' || f.parent !== sessionId) continue;
      const info = await this.c.send('Target.getTargetInfo', { targetId: f.targetId }).catch(() => null);
      const url = (info && info.targetInfo && info.targetInfo.url) || '';
      const m = this.challengeFrame.test(url) ? TS_SITEKEY.exec(url) : null;
      if (!m || keys.has(m[1])) continue;
      keys.add(m[1]);
      if (!top) {
        const tree = await this.c.send('Page.getFrameTree', {}, sessionId).catch(() => null);
        if (!tree) return out;
        top = tree.frameTree.frame;
      }
      out.push({ type: 'turnstile', url: top.url, sitekey: m[1], frameId: top.id, loaderId: top.loaderId,
        solved: await inFrame(this.c, sessionId, top.id, TS_FILLED) === true, via: 'frame' });
    }
    return out;
  }

  /** Whether the same CAPTCHA (type and key) is still there and open on the target, frame-found widgets included. */
  async stillOpen(sessionId, cap) {
    const now = await this.scan(sessionId);
    const same = now.find((x) => x.type === cap.type && (x.sitekey || x.captcha_id || x.gt || '') === (cap.sitekey || cap.captcha_id || cap.gt || ''));
    return !!same && !same.solved;
  }

  /** Whether the display's pointer can click (asked once): xdotool reaches the display, and the window manager
   *  does not take its presses (a template from before the click rung: Chromium input then). */
  async hasX() {
    if (this.xOk === undefined) {
      if (wmTakesPresses(this.wmConfig)) {
        this.xOk = false;
        this.log('captcha click: the window manager takes the display\'s presses; Chromium input instead');
      } else this.xOk = await xdo(this.display, ['getmouselocation'], 5000).then(() => true, () => false);
    }
    return this.xOk;
  }

  /** Just before a press: why not, or null. The point must be the frame's (nothing drawn over it), twice a frame
   *  apart (captcha-solver.cjs), the frame still Cloudflare's, and no person holding the browser. */
  async blocked({ sessionId, to, owner, box }) {
    const hits = async () => {
      const v = ((await this.c.send('Page.getLayoutMetrics', {}, sessionId)) || {}).cssLayoutViewport;
      if (!v) return false;
      const hit = await this.c.send('DOM.getNodeForLocation', { x: Math.round(to.x + v.pageX), y: Math.round(to.y + v.pageY), includeUserAgentShadowDOM: true, ignorePointerEventsNone: false }, sessionId).catch(() => null);
      return !!hit && hit.backendNodeId === owner.backendNodeId;
    };
    if (!await hits()) return 'covered';
    await sleep(17);
    if (!await hits()) return 'covered';
    if (!await this.challengeFrameNow(box.targetId)) return 'the frame left the challenge platform';
    if (held(Date.now(), this.holdFile)) return 'a person has the browser';
    return null;
  }

  /**
   * The click with the display's own pointer (X11 XTest, as a mouse gives): what reaches the page is input from
   * the window system, screen coordinates and all. Where the viewport sits on the screen is first taken from the
   * window's bounds (the page fills the window's width, below its toolbars), then corrected by where the page's
   * own document saw the pointer land, and checked once more; the approach is a human path, and the page must have
   * seen it up to the frame's edge (no other window over the browser's there). Anything off: not pressed here.
   */
  async pressX(at) {
    const { sessionId, fb, cb, to, ev } = at;
    const c = this.c, t = this.targets.get(sessionId);
    const win = await c.send('Browser.getWindowForTarget', { targetId: t.targetId }).catch(() => null);
    const vp = ((await c.send('Page.getLayoutMetrics', {}, sessionId)) || {}).cssVisualViewport;
    if (!win || !win.bounds || !vp) return { ok: false, why: 'no window bounds' };
    let o = { x: win.bounds.left, y: win.bounds.top + Math.max(0, win.bounds.height - vp.clientHeight) };
    const seen = async () => JSON.parse(await ev(TRACK) || '{"n":0}');
    const moveTo = async (p) => { await xdo(this.display, ['mousemove', String(o.x + p.x), String(o.y + p.y)]); await sleep(80); return seen(); };
    const before = await seen();
    const start = startPoint(to, fb, vp, this.rnd);
    let s = await moveTo(start);
    if (s.n === before.n) { start.x += 2; start.y += 1; s = await moveTo(start); }
    if (s.n === before.n) return { ok: false, why: 'the page saw no pointer move' };
    o = { x: o.x + start.x - s.x, y: o.y + start.y - s.y };
    const check = { x: start.x - 3, y: start.y + 2 };
    s = await moveTo(check);
    if (Math.abs(s.x - check.x) > 1 || Math.abs(s.y - check.y) > 1) return { ok: false, why: `the pointer landed at ${s.x},${s.y}, not ${check.x},${check.y}` };
    await xdo(this.display, xdoPath(path(check, to, cb.w, this.rnd).map((p) => ({ x: o.x + p.x, y: o.y + p.y, dt: p.dt }))), 30_000);
    s = await seen();
    if (offBox(s, fb) > 40) return { ok: false, why: `the page saw the pointer last at ${s.x},${s.y}, away from the frame` };
    await sleep(90 + this.rnd() * 220);
    const why = await this.blocked(at);
    if (why) return { ok: false, why, stop: true };
    await xdo(this.display, ['mousedown', '1', 'sleep', (0.06 + this.rnd() * 0.07).toFixed(3), 'mouseup', '1']);
    return { ok: true, via: 'display' };
  }

  /** The click with Chromium's input (headless, or no display): the moves along a human path to the page, then the
   *  press and the release to the widget's own frame at the point in it, with an X11 button's pressure
   *  (captcha-solver.cjs, which measured those events equal to the ones a press routed from the page gives). */
  async pressCdp(at) {
    const { sessionId, box, fb, cb, to } = at;
    const c = this.c;
    const vp = ((await c.send('Page.getLayoutMetrics', {}, sessionId)) || {}).cssVisualViewport || { clientWidth: 1280, clientHeight: 720 };
    const from = this.pointer.get(sessionId) || { x: Math.round(Math.min(vp.clientWidth - 5, to.x + 120 + this.rnd() * 400)), y: Math.round(Math.min(vp.clientHeight - 5, to.y + 60 + this.rnd() * 250)) };
    for (const p of path(from, to, cb.w, this.rnd)) {
      await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y, button: 'none', buttons: 0 }, sessionId);
      this.pointer.set(sessionId, { x: p.x, y: p.y });
      await sleep(p.dt);
    }
    await sleep(90 + this.rnd() * 220);
    const why = await this.blocked(at);
    if (why) return { ok: false, why, stop: true };
    const local = { x: to.x - fb.x, y: to.y - fb.y };
    await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: local.x, y: local.y, button: 'left', buttons: 1, clickCount: 1, force: PRESS_FORCE }, box.session);
    await sleep(60 + this.rnd() * 70);
    await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: local.x, y: local.y, button: 'left', buttons: 0, clickCount: 1 }, box.session);
    return { ok: true, via: 'chromium input' };
  }

  /** The ladder for one CAPTCHA. Returns { type, outcome, rung, ms, ... }. */
  async work(sessionId, cap, key, opts) {
    const t0 = Date.now(), site = siteOf(cap.url);
    const nav = (this.targets.get(sessionId) || {}).nav;
    // The top document the CAPTCHA was found on, before anything a solve makes it do.
    const top = (this.targets.get(sessionId) || {}).url || '';
    const view = { type: cap.type, url: cap.url, sitekey: cap.sitekey, ...(cap.version ? { version: cap.version } : {}) };
    this.report({ event: 'captcha.detected', ...view });
    const passed = (clicks) => {
      // A carried token went in while this look waited or clicked (land): that is the pass, already reported.
      const pre = this.preempted.get(key);
      if (pre) return pre;
      // One is going in right now: whether this pass is the widget's own or that token's, land tells, and reports it.
      if (this.landing.has(key)) {
        this.yielded.set(key, { view, t0, clicks });
        return { ...view, outcome: 'deferred', ms: Date.now() - t0 };
      }
      this.markDone(sessionId, key, nav);
      this.hard.delete(site);
      const r = { ...view, outcome: 'passed', rung: clicks ? 'click' : 'wait', ms: Date.now() - t0, ...(clicks ? { clicks } : {}) };
      this.report({ event: 'captcha.solved', method: 'waited', ...r });
      return r;
    };
    // (b2) is on: a challenge page that shows its checkbox (Cloudflare's interactive challenge waits for a click).
    const clicking = !opts.manual && this.click && cap.type === 'cloudflare_challenge';
    // Click-first for a Turnstile widget whose checkbox shows within its wait (clickWidget).
    const widgetClicking = !opts.manual && this.click && cap.type === 'turnstile';
    // (b) the pass the identity may earn by itself, given its time; a checkbox shown cuts it short.
    const waitMs = opts.manual ? 0 : this.waitFor(cap.type);
    for (const end = t0 + waitMs; Date.now() < end;) {
      await sleep(Math.min(WAIT_STEP_MS, Math.max(0, end - Date.now())));
      if (this.preempted.has(key)) return this.preempted.get(key);
      if (clicking ? await challengeGone(this.c, sessionId) : !await this.stillOpen(sessionId, cap)) return passed(0);
      // A checkbox shown: no pass is coming by itself; the click (b2) or the solver (c) now.
      if (CHECKBOX_TYPES.has(cap.type) && (!clicking || Date.now() - t0 >= CLICK_AFTER_MS) && await this.challengeBox(sessionId)) break;
    }
    // (b2) the page's own checkbox, clicked as a person clicks it: free, as the wait is.
    if (clicking) {
      const k = await this.clickRung(sessionId, cap, t0);
      if (k.passed) return passed(k.clicks);
    } else if (widgetClicking) {
      const k = await this.clickWidget(sessionId, cap, t0, () => this.preempted.has(key));
      if (k.passed) return passed(k.clicks);
    }
    if (this.preempted.has(key)) return this.preempted.get(key);
    // Left alone after it kept rejecting the browser.
    const until = this.held.get(site);
    if (!opts.manual && until && until > Date.now()) {
      this.markDone(sessionId, key, nav);
      const r = { ...view, outcome: 'failed', code: 'captcha_repeats', ms: Date.now() - t0 };
      this.report({ event: 'captcha.failed', ...r, reason: 'the site keeps rejecting this exit: it is left alone for 10 minutes' });
      return r;
    }
    // Rate-limited right after a solve (recovery): the next solve would meet the same rate.
    const rateUntil = this.rateHeld.get(site);
    if (!opts.manual && rateUntil && rateUntil > Date.now()) {
      this.markDone(sessionId, key, nav);
      const r = { ...view, outcome: 'failed', code: 'captcha_repeats', ms: Date.now() - t0 };
      this.report({ event: 'captcha.failed', ...r, reason: 'the site rate-limited this exit right after a solve: no second solve there for 10 minutes' });
      return r;
    }
    // (d) a hard challenge again and again on this site: another exit first. A challenge page is
    // loaded again from it (the ladder starts over there); a widget is still solved below.
    if (!opts.manual && this.countHard(site) >= MOVE_AFTER) {
      const m = await this.tryMove(cap, view);
      if (m === 'moved' && CLEARANCE.has(cap.type)) {
        this.markDone(sessionId, key, nav);
        await this.c.send('Page.reload', { ignoreCache: false }, sessionId).catch(() => {});
        return { ...view, outcome: 'failed', code: 'captcha_repeats', rung: 'exit', exit_moved: true, ms: Date.now() - t0 };
      }
      if (m === 'advise') this.advise(view, t0);
    }
    // (c) the solver.
    const { frameId, loaderId, solved, visible, callback, via, ...challenge } = cap;
    if (opts.action && cap.type === 'recaptcha_v3') challenge.action = opts.action;
    // When, from the detection, the solver is asked (and how long it took): the ladder's timing in the guest's log.
    const t1 = Date.now();
    this.log(`captcha ${cap.type} on ${hostOf(cap.url)}: asking the solver ${t1 - t0} ms after its detection`);
    // With the carry on (CARRY_TYPES), one owner per widget: a solve already asked for the same widget in this tab on this
    // host (its look started before this one asked: a reload while it waited or clicked) is the one; it is carried here
    // when it answers. Otherwise this look's solve is in flight until it answers and, if its document went away (or is
    // going: a navigation started that has not committed), the answer is kept for the tab's next document (keep).
    const ck = this.carry && !opts.manual ? carryKey(sessionId, cap) : null;
    // Right before the ask (nothing awaited from here to it): a carried token that went into this widget while this
    // look was busy elsewhere (a move of the exit, the click) is its pass; no solve of its own.
    if (ck && this.preempted.has(key)) return this.preempted.get(key);
    if (ck && this.landing.has(key)) return { ...view, outcome: 'deferred', ms: Date.now() - t0 };
    if (ck && this.inflight.has(ck)) {
      this.log(`captcha ${cap.type} on ${hostOf(cap.url)}: a solve of this widget is already in flight in this tab; no second one`);
      return { ...view, outcome: 'deferred', ms: Date.now() - t0 };
    }
    // A solve kept for this widget while this look waited or clicked: it goes in here, no solve of this look's own.
    const kept = ck ? this.takeCarry(ck, cap) : null;
    if (kept) return this.land(sessionId, cap, key, kept, { own: key });
    if (ck) { this.inflight.set(ck, (this.inflight.get(ck) || 0) + 1); this.asking.add(key); }
    let ans, gone = false, early = false;
    try {
      ans = await this.solve(challenge).catch((e) => ({ error: e.message, code: 'solver_unavailable' }));
      gone = !!(ans && ans.solution) && ((!!ck && !!(this.targets.get(sessionId) || {}).leaving) || !await sameDocument(this.c, sessionId, cap));
      // The same document, but its widget has not drawn the field the token goes in yet (READY), with the carry on or off.
      early = !gone && !!(ans && ans.solution) && !await takesToken(this.c, sessionId, cap);
      if ((gone || early) && ck) this.keep(ck, cap, ans, view, t0);
    } finally {
      if (ck) { const n = (this.inflight.get(ck) || 1) - 1; if (n > 0) this.inflight.set(ck, n); else this.inflight.delete(ck); }
    }
    this.log(`captcha ${cap.type} on ${hostOf(cap.url)}: the solver answered in ${Date.now() - t1} ms (${ans && ans.solution ? 'solved' : (ans && ans.code) || 'no answer'})`);
    if (!ans || !ans.solution) {
      this.markDone(sessionId, key, nav);
      const r = { ...view, outcome: 'failed', code: (ans && ans.code) || 'solver_failed', error: ans && ans.error, ms: Date.now() - t0 };
      this.report({ event: 'captcha.failed', ...r, solve_id: ans && ans.id });
      // A challenge page no solve can be asked for here (a managed exit is never given to the
      // solver): another exit is the rung left, and the page again from it.
      if (!opts.manual && CLEARANCE.has(cap.type) && r.code === 'needs_own_exit') {
        const m = await this.tryMove(cap, view);
        if (m === 'moved') {
          await this.c.send('Page.reload', { ignoreCache: false }, sessionId).catch(() => {});
          return { ...r, exit_moved: true };
        }
        if (m === 'advise') this.advise(view, t0);
      }
      return r;
    }
    // Without the carry, a token that answered before its widget drew its field waits for that field on this document
    // (fieldOrTimeout); a document that went away meanwhile drops it, as below.
    if (early && !ck) {
      const w0 = Date.now();
      const field = await this.fieldOrTimeout(sessionId, cap);
      gone = !field;
      early = false;
      this.log(`captcha ${cap.type} on ${hostOf(cap.url)}: the token waited ${Date.now() - w0} ms for its widget's field (${field === 'drawn' ? 'drawn'
        : field === 'held' ? 'not drawn within the hold: put in as before' : 'the page went on'})`);
    }
    // A solve takes seconds: the page may have moved on meanwhile. A token is put only into the
    // document it was asked for, or (CARRY_TYPES) into the same widget on the tab's next document of its host, once
    // that widget can take it.
    if (gone || early) {
      // Done on this document (a widget that never takes the token is not solved again here); the kept token still goes in.
      if (early) this.markDone(sessionId, key, nav);
      if (ck) return this.landNow(sessionId, ck, cap, view, t0, ans.id, hostOf(top), key);
      const r = { ...view, outcome: 'failed', code: 'page_navigated', ms: Date.now() - t0, solve_id: ans.id };
      this.report({ event: 'captcha.failed', ...r, reason: 'the page changed while the CAPTCHA was solved: the token was not used' });
      return r;
    }
    let did = null;
    try { did = await inject(this.c, sessionId, cap, ans.solution); } catch (e) { did = { error: e.message }; }
    this.markDone(sessionId, key, nav);
    // The page the solve was for: where a 429 right after it loads again (recovery).
    if (/^https?:\/\//i.test(top)) this.solvedAt.set(site, { at: Date.now(), url: top });
    // A clearance the site does not take (the challenge is back after the reload): the site
    // rejects the exit. Another exit and the page again from it; else the site is left alone.
    if (CLEARANCE.has(cap.type)) {
      await sleep(SETTLE_MS);
      if (await this.stillOpen(sessionId, cap)) {
        const r = { ...view, outcome: 'failed', code: 'clearance_rejected', ms: Date.now() - t0, solve_id: ans.id, injected: did };
        this.report({ event: 'captcha.failed', ...r });
        if (opts.manual) return r;
        if (await this.tryMove(cap, view) === 'moved') {
          await this.c.send('Page.reload', { ignoreCache: false }, sessionId).catch(() => {});
          return { ...r, exit_moved: true };
        }
        this.hold(cap, view, t0, { solve_id: ans.id });
        return r;
      }
    }
    const r = { ...view, outcome: 'solved', rung: 'solver', ms: Date.now() - t0, solve_id: ans.id, injected: did,
      ...(opts.manual && cap.type === 'recaptcha_v3' ? { token: ans.solution.token } : {}) };
    this.report({ event: 'captcha.injected', ...r });
    return r;
  }

  /** Without the carry: a token that answered before its widget drew its response field (READY) waits for that field on
   *  the document it was asked for, looked for every READY_STEP_MS, at most readyHoldMs. 'drawn' once the field is there,
   *  'held' once the hold ran out on that document (the token then goes in as it did before: its callback, for a widget
   *  no script draws); '' when the document went away meanwhile. */
  async fieldOrTimeout(sessionId, cap) {
    for (const end = Date.now() + this.readyHoldMs; ;) {
      if (this.stopped || !await sameDocument(this.c, sessionId, cap)) return '';
      if (await takesToken(this.c, sessionId, cap)) return 'drawn';
      if (Date.now() >= end) return 'held';
      await sleep(READY_STEP_MS);
    }
  }

  /** Keeps a solve whose document went away (CARRY_TYPES) for the same widget on the tab's next document of its host,
   *  CARRY_MS from its answer; then its token is dropped, reported as page_navigated (the solve is still paid). */
  keep(ck, cap, ans, view, t0) {
    this.keepCarried(ck, { solution: ans.solution, id: ans.id, host: hostOf(cap.url), view, t0, until: Date.now() + CARRY_MS, timer: null });
  }

  /** Holds a kept solve (again) until its `until`; one held before for the same widget is dropped. */
  keepCarried(ck, e) {
    const old = this.carried.get(ck);
    if (old && old !== e) { this.carried.delete(ck); clearTimeout(old.timer); this.dropCarried(old); }
    clearTimeout(e.timer);
    e.timer = setTimeout(() => { if (this.carried.get(ck) === e) { this.carried.delete(ck); this.dropCarried(e); } }, Math.max(0, e.until - Date.now()));
    this.carried.set(ck, e);
  }

  dropCarried(e) {
    this.report({ event: 'captcha.failed', ...e.view, outcome: 'failed', code: 'page_navigated', ms: Date.now() - e.t0, solve_id: e.id,
      reason: 'the page changed while the CAPTCHA was solved and no page of the same site showed it again: the token was not used' });
  }

  /** A kept solve for widget `ck` whose host this tab's document has: taken (once) for `cap`, else null. */
  takeCarry(ck, cap) {
    const e = ck ? this.carried.get(ck) : null;
    if (!e || hostOf(cap.url) !== e.host) return null;
    this.carried.delete(ck);
    clearTimeout(e.timer);
    return e;
  }

  /** Right after a solve was kept (keep): a widget of the top document whose tab is now on another host drops it at
   *  once; the tab's document now showing the same widget gets it at once; otherwise the next look that finds it does
   *  (pass). `topHost`: the host of the top document the widget was found under; `ownKey`: the look that kept it. */
  async landNow(sessionId, ck, cap, view, t0, id, topHost, ownKey) {
    const t = this.targets.get(sessionId);
    const kept = { ...view, outcome: 'carried', ms: Date.now() - t0, solve_id: id };
    if (!t || t.leaving) return kept;
    if (hostOf(cap.url) === topHost && hostOf(t.url) !== topHost) {
      const e = this.carried.get(ck);
      if (e) { this.carried.delete(ck); clearTimeout(e.timer); this.dropCarried(e); }
      return { ...view, outcome: 'failed', code: 'page_navigated', ms: Date.now() - t0, solve_id: id };
    }
    const here = (await this.scan(sessionId)).find((x) => !x.solved && carryKey(sessionId, x) === ck);
    const e = here ? this.takeCarry(ck, here) : null;
    if (!e) return kept;
    // The widget there may have a look of its own (a reload while the kept solve was asked): it owns the widget; the
    // carried token goes in ahead of it only while it has not asked the solver (land). Without one, the widget is this
    // land's while it runs (busy): no look starts on it and asks for a second solve meanwhile.
    const hk = capKey(sessionId, here);
    if (hk === ownKey) return this.land(sessionId, here, hk, e, { own: ownKey });
    if (this.busy.has(hk)) return this.land(sessionId, here, hk, e, { owned: true, own: ownKey });
    this.busy.add(hk);
    try { return await this.land(sessionId, here, hk, e, { own: ownKey }); }
    finally { this.busy.delete(hk); }
  }

  /** A kept solve put into the same widget on this tab's document: the solve already paid for, and no other. A widget
   *  that cannot take it yet (READY) is looked at again for READY_WAIT_MS, then left to the next look, the solve kept.
   *  Right before it goes in, one owner per widget: a look that asked the solver for this widget keeps it (the carried
   *  token is dropped); and the exact document and host: the widget's frame still holds the document it was found in,
   *  of the host the token was solved for (checked again in the page as it is written). Anything else drops it
   *  (page_navigated): a token never goes into another host's page. `owned`: a look of the widget's own is still
   *  waiting or clicking; it ends with this result instead of a solve (preempted). `own`: the look this runs in, whose
   *  own ask is not another owner's. */
  async land(sessionId, cap, key, e, { owned = false, own = null } = {}) {
    const drop = (why) => {
      this.log(`captcha ${cap.type} on ${hostOf(cap.url)}: a carried solve dropped (${why})`);
      this.dropCarried(e);
      return { ...e.view, outcome: 'failed', code: 'page_navigated', ms: Date.now() - e.t0, solve_id: e.id };
    };
    const asked = () => key !== own && this.asking.has(key);
    for (const end = Date.now() + READY_WAIT_MS; !await takesToken(this.c, sessionId, cap);) {
      if (asked()) return drop('the widget\'s own solve was asked');
      if (Date.now() >= end || this.stopped || Date.now() >= e.until) {
        this.keepCarried(carryKey(sessionId, cap), e);
        return { ...e.view, outcome: 'carried', ms: Date.now() - e.t0, solve_id: e.id };
      }
      await sleep(READY_STEP_MS);
    }
    if (asked()) return drop('the widget\'s own solve was asked');
    // From here the widget is the carried token's until it is done (landing): no other look starts on it or asks, even
    // one that ended meanwhile and freed the widget (busy). Its own look, still waiting or clicking, ends with this
    // token's pass once it went in (preempted), and a pass that look saw while it went in is land's to tell (yielded).
    const r = { ...e.view, url: cap.url, outcome: 'solved', rung: 'solver', carried: true, solve_id: e.id };
    this.landing.add(key);
    try {
      const lost = (why) => { if (this.preempted.get(key) === r) this.preempted.delete(key); return drop(why); };
      const now = await frameNow(this.c, sessionId, cap.frameId);
      if (!now || now.loaderId !== cap.loaderId || hostOf(now.url) !== e.host) return lost('the page went on');
      const t = this.targets.get(sessionId) || {}, nav = t.nav, top = t.url || '';
      let did = null;
      try { did = await inject(this.c, sessionId, cap, e.solution, e.host); } catch (err) { did = { error: err.message }; }
      if (did && did.refused === 'solved') {
        // The widget passed meanwhile (a click, or by itself): its own token stands, and that pass is a free one (its look
        // reports it, or land does for a look that yielded it); the carried solve was paid and not used: said so.
        if (this.preempted.get(key) === r) this.preempted.delete(key);
        this.markDone(sessionId, key, nav);
        const y = this.yielded.get(key);
        if (y) {
          this.hard.delete(siteOf(cap.url));
          this.report({ event: 'captcha.solved', method: 'waited', ...y.view, outcome: 'passed', rung: y.clicks ? 'click' : 'wait', ms: Date.now() - y.t0, ...(y.clicks ? { clicks: y.clicks } : {}) });
        }
        this.log(`captcha ${cap.type} on ${hostOf(cap.url)}: a carried solve not used: the widget passed meanwhile`);
        const u = { ...e.view, outcome: 'failed', code: 'passed_meanwhile', ms: Date.now() - e.t0, solve_id: e.id };
        this.report({ event: 'captcha.failed', ...u, reason: 'the widget passed by itself while the solve was carried to it: the token was not used' });
        return u;
      }
      if (did && did.refused === 'unclear') return lost('its field could not be told from another widget\'s that holds a token');
      if (did && did.refused) return lost('the page went on to another host');
      if (owned) this.preempted.set(key, r);
      this.markDone(sessionId, key, nav);
      if (/^https?:\/\//i.test(top)) this.solvedAt.set(siteOf(cap.url), { at: Date.now(), url: top });
      this.log(`captcha ${cap.type} on ${hostOf(cap.url)}: a solve whose page went away put into the same widget on the next page`);
      Object.assign(r, { ms: Date.now() - e.t0, injected: did });
      this.report({ event: 'captcha.injected', ...r });
      return r;
    } finally {
      this.landing.delete(key);
      this.yielded.delete(key);
    }
  }

  /** Manual: one pass over every page now (no wait), each open CAPTCHA solved. */
  async once() {
    const deadline = Date.now() + 3000;
    while (![...this.targets.values()].some((t) => t.type === 'page') && Date.now() < deadline) await sleep(100);
    const out = [];
    for (const [sessionId, t] of this.targets) {
      if (t.type !== 'page' && t.type !== 'iframe') continue;
      out.push(...await this.pass(sessionId, { manual: true, action: this.action }));
    }
    return out;
  }
}

// ── in the guest ────────────────────────────────────────────────────────────

/** The control plane's guest routes (browsers/captcha.ts GUEST_*), with the per-browser token. */
function controlPlane(cfg, log) {
  const call = async (method, path, body, timeoutMs) => {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const r = await fetch(cfg.endpoint.replace(/\/+$/, '') + path, {
        method, signal: ac.signal,
        headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json', 'user-agent': 'pt-captcha-agent/1' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const j = await r.json().catch(() => ({}));
      return { status: r.status, body: j };
    } finally { clearTimeout(t); }
  };
  return {
    /** Asks for a solve and waits for its end (the control plane answers within ~25 s, then is asked again). */
    async solve(challenge, manual) {
      let r = await call('POST', '/v1/browser-captcha/solves', { challenge, manual: !!manual }, SOLVE_CALL_MS);
      for (let i = 0; i < 8 && r.status === 200 && r.body.status === 'pending'; i++) {
        r = await call('GET', `/v1/browser-captcha/solves/${encodeURIComponent(r.body.id)}`, null, SOLVE_CALL_MS);
      }
      if (r.status === 200 && r.body.status === 'solved') return { id: r.body.id, solution: r.body.solution };
      return { id: r.body && r.body.id, error: (r.body && r.body.error) || `answered ${r.status}`, code: (r.body && r.body.code) || 'solver_failed' };
    },
    /** Asks for another exit (rung d). The control plane answers within ~35 s. */
    async moveExit(at) {
      const r = await call('POST', '/v1/browser-captcha/exit', at, 60_000);
      return r.status === 200 ? r.body : { moved: false, code: (r.body && r.body.code) || 'exit_move_failed', error: (r.body && r.body.error) || `answered ${r.status}` };
    },
    /** Mode "auto": a blocked page; the answer comes once the egress changed (or why it did not). */
    async egress(body) {
      const r = await call('POST', '/v1/browser-captcha/egress', body, 45_000);
      return r.status === 200 ? r.body : { action: 'none', code: (r.body && r.body.code) || 'egress_failed', error: (r.body && r.body.error) || `answered ${r.status}` };
    },
    /** Mode "auto": the page after a change passed. */
    async worked(body) { await call('POST', '/v1/browser-captcha/egress/worked', body, 10_000); },
    /** Mode "auto": clean loads on the exit; the answer may take the browser back to direct. */
    async clean(body) {
      const r = await call('POST', '/v1/browser-captcha/egress/clean', body, 30_000);
      return r.status === 200 ? r.body : { action: 'none', code: (r.body && r.body.code) || 'egress_failed' };
    },
    /** Recovery: the exit refused this page; the answer comes once the exit was switched (or why not). */
    async recover(body) {
      const r = await call('POST', '/v1/browser-captcha/recover', body, 30_000);
      return r.status === 200 ? r.body : { action: 'none', code: (r.body && r.body.code) || 'recover_failed', error: (r.body && r.body.error) || `answered ${r.status}` };
    },
    /** Recovery: the page after a switch passed (ok) or was blocked again. */
    async recoverResult(body) { await call('POST', '/v1/browser-captcha/recover/result', body, 10_000); },
    /** The platform rung: the page after a switch passed (ok) or was refused again; the control plane remembers a pass. */
    async platform(body) { await call('POST', '/v1/browser-captcha/platform', body, 10_000); },
    /** Mode "auto": the browser's egress now (an agent that restarted reads it, not its config's). */
    async state() {
      const r = await call('GET', '/v1/browser-captcha/egress', null, 10_000);
      return r.status === 200 && r.body && (r.body.egress === 'direct' || r.body.egress === 'residential') ? r.body.egress : null;
    },
    report(ev) {
      // Only what the control plane does not see itself: the free passes and what the agent found.
      // The exit move's own event comes from the control plane.
      if (ev.event !== 'captcha.detected' && !(ev.event === 'captcha.solved' && ev.method === 'waited') && !['captcha_repeats', 'clearance_rejected', 'page_navigated', 'passed_meanwhile', 'slide_rejected'].includes(ev.code)) return;
      call('POST', '/v1/browser-captcha/events', ev, 10_000).catch((e) => log('captcha event not sent:', e.message));
    },
  };
}

/** Chromium's browser target on the DevTools port, as the CDP proxy finds it. */
async function browserWsUrl(port) {
  for (;;) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`);
      const v = await r.json();
      const m = /^ws:\/\/[^/]+(\/devtools\/browser\/[\w-]+)$/.exec(v.webSocketDebuggerUrl || '');
      if (m) return `ws://127.0.0.1:${port}${m[1]}`;
    } catch { /* Chromium starting */ }
    await sleep(500);
  }
}

/**
 * Ends every web connection in the guest (TCP to :80 and :443), so Chromium dials again under the
 * egress just applied: the host decides a connection's egress when it is made, and one made before
 * a change to the residential exit was left hanging (Dev 2026-12-05: a load on a pooled connection
 * timed out at 20 s; after this reset it loaded through the exit in 1.3 s). Chromium retries an
 * idempotent request whose pooled connection died. Root's (the agent runs as root): ss -K needs
 * CAP_NET_ADMIN. This agent's own connection to the control plane is one of them; its next call dials again.
 */
function resetChromiumSockets() {
  return new Promise((resolve, reject) => {
    execFile('ss', ['-K', 'dport', '=', ':443', 'or', 'dport', '=', ':80'], { timeout: 5000 }, (e) => (e ? reject(e) : resolve()));
  });
}

/**
 * The line the agent logs once it runs, which the create waits for (image.ts CAPTCHA_AGENT_READY and
 * captchaAgentInstallCmd): solving only when asked; watching for CAPTCHAs; or, in mode "auto", every
 * page for blocks on its egress.
 */
/** What the agent logs while it waits for its config (image.ts CAPTCHA_AGENT_IDLE). */
const IDLE_LINE = 'idle: no config yet';
/** Beside its config, root's: while it idles, this agent's pid (image.ts CAPTCHA_AGENT_IDLE_FILE); once it
 *  runs on a config with a nonce, that nonce (CAPTCHA_AGENT_STARTED_FILE). What the fill and a claim check,
 *  never the log, whose tail a busy browser can push them out of. */
const stateFiles = (config) => {
  const dir = require('path').dirname(config);
  return { idle: require('path').join(dir, 'captcha-agent.idle'), started: require('path').join(dir, 'captcha-agent.started') };
};
/** How often it looks for the config besides the directory watch (which can miss an event). */
const IDLE_POLL_MS = 250;
/** Resolves once `file` exists: a watch on its directory, and a slower look in case the watch misses. */
function configAppears(file) {
  const dir = require('path').dirname(file), base = require('path').basename(file);
  return new Promise((resolve) => {
    let w = null, t = null, done = false;
    const check = () => {
      if (done || !fs.existsSync(file)) return;
      done = true; clearInterval(t); try { w && w.close(); } catch { /* closed */ }
      resolve();
    };
    try { w = fs.watch(dir, (_e, name) => { if (!name || name === base) check(); }); } catch { /* the poll alone */ }
    t = setInterval(check, IDLE_POLL_MS);
    check();
  });
}
/** A claim's nonce in its config (browsers/captcha.ts), named in the start line the claim waits for. */
const nonceOf = (cfg) => (typeof cfg.nonce === 'string' && /^[\w-]{1,64}$/.test(cfg.nonce) ? ` (nonce ${cfg.nonce})` : '');

function startLine(cfg, egress) {
  const recover = cfg.recover === true && !egress;
  if (cfg.mode !== 'auto' && !egress) return recover ? 'watching pages (first-page blocks, solving only when asked)' : 'manual mode: solving only when asked';
  return egress ? `watching pages (egress ${egress}${cfg.mode === 'auto' ? ', solving CAPTCHAs' : ''})`
    : recover ? 'watching for CAPTCHAs and first-page blocks' : 'watching for CAPTCHAs';
}

async function main(argv) {
  const log = (...a) => console.log('[pt-captcha]', ...a);
  // Started before its browser has a config (a warm pool's, above): wait for it. A manual pass needs one.
  const state = stateFiles(argv[0]);
  if (argv[1] !== '--once' && !fs.existsSync(argv[0])) {
    try { fs.writeFileSync(state.idle, `${process.pid}\n`, { mode: 0o644 }); } catch (e) { log('idle: its state file:', e.message); }
    log(IDLE_LINE);
    await configAppears(argv[0]);
    try { fs.unlinkSync(state.idle); } catch { /* gone */ }
  }
  const cfg = JSON.parse(fs.readFileSync(argv[0], 'utf8'));
  if (!cfg || typeof cfg.endpoint !== 'string' || typeof cfg.token !== 'string') process.exit(3);
  const port = Number(cfg.port || process.env.PT_CHROMIUM_PORT || 9222);
  const cp = controlPlane(cfg, log);
  const once = argv[1] === '--once';
  let egress = !once && (cfg.egress === 'direct' || cfg.egress === 'residential') ? cfg.egress : null;
  // The config names the egress at create; after a change and a restart, the control plane's is the one.
  if (egress) egress = (await cp.state().catch(() => null)) || egress;
  // First-page block recovery watches pages in either CAPTCHA mode (manual solves only when asked).
  const recover = !once && cfg.recover === true && !egress;
  // The claim's nonce, for the claim that waits on it (image.ts captchaAgentClaimCmd): once this agent runs.
  const started = () => { if (nonceOf(cfg)) { try { fs.writeFileSync(state.started, `${cfg.nonce}\n`, { mode: 0o644 }); } catch (e) { log('its started file:', e.message); } } };
  // The platform rung where the control plane turned it on (browserPlatformAuto): watches pages in either mode.
  const platformAuto = !once && cfg.platform_auto && typeof cfg.platform_auto === 'object' ? cfg.platform_auto : null;
  if (!once && cfg.mode !== 'auto' && !egress && !recover && !platformAuto) {
    log(startLine(cfg, egress) + nonceOf(cfg));
    started();
    setInterval(() => {}, 1 << 30);
    return;
  }
  const opts = once && argv[2] ? JSON.parse(argv[2]) : {};
  const agent = new Agent({ url: await browserWsUrl(port), solve: (ch) => cp.solve(ch, once), moveExit: once ? null : (at) => cp.moveExit(at),
    report: (e) => cp.report(e), log, wait: cfg.wait, auto: !once, onlyType: opts.type, action: opts.action,
    // The reset only where the control plane said so (the guest's config): it ends every web
    // connection of the machine it runs on.
    solving: once || cfg.mode === 'auto', egress, reportBlock: (b) => cp.egress(b), reportWorked: (b) => cp.worked(b), reportClean: (b) => cp.clean(b),
    readEgress: () => cp.state(), resetSockets: cfg.reset_sockets === true ? resetChromiumSockets : null,
    recover, reportRecover: (b) => cp.recover(b), reportRecoverResult: (b) => cp.recoverResult(b),
    // The exit ladder where the control plane turned it on (the org's browserBlockLadder): absent, one exit a site.
    recoverSwitches: Number.isInteger(cfg.recover_switches) ? cfg.recover_switches : 1,
    recoverBudgetMs: Number.isInteger(cfg.recover_budget_ms) ? cfg.recover_budget_ms : RECOVER_BUDGET_MS,
    // Cloudflare's edge refusing the exit outright, where the control plane turned it on (browserBlockCloudflare).
    recoverCf: cfg.recover_cf === true,
    // PerimeterX's press-and-hold challenge on a first page, one switch without the ladder (browserBlockPerimeterX).
    recoverPx: cfg.recover_px === true,
    // The click rung where the control plane turned it on; a headful browser's display, when its socket is there.
    click: !once && cfg.click === true, display: fs.existsSync(X_SOCKET) ? X_DISPLAY : null,
    // The slide rung on DataDome's "slide right" CAPTCHA where the control plane turned it on.
    slide: !once && cfg.slide === true,
    // The carry of a solve whose page went away where the control plane turned it on (captchaCarry, off by default).
    carry: !once && cfg.carry === true,
    platformAuto, reportPlatform: (b) => cp.platform(b), platformStateFile: platformAuto ? PLATFORM_STATE_FILE : null });
  await agent.start();
  if (!once && egress) setInterval(() => { agent.checkEgress().catch((e) => log('auto: egress check:', e.message)); }, STATE_EVERY_MS);
  if (once) {
    const out = await agent.once().catch((e) => [{ outcome: 'failed', code: 'agent_error', error: e.message }]);
    process.stdout.write(JSON.stringify({ captchas: out }) + '\n');
    agent.stop();
    process.exit(0);
  }
  log(startLine(cfg, egress) + nonceOf(cfg));
  started();
  if (agent.click) log(`clicking challenge pages with ${agent.display ? 'the display\'s pointer' : 'Chromium input'}`);
  if (agent.slide) log('sliding DataDome\'s slider CAPTCHA with Chromium input');
  if (agent.platformAuto) log(`switching the platform for sites that refuse it (now ${agent.platform})`);
  await new Promise((r) => { const t = setInterval(() => { if (agent.closed) { clearInterval(t); r(); } }, 1000); });
  log('the CDP connection closed; exiting (the supervisor starts it again)');
  process.exit(0);
}

module.exports = { DETECT, VERDICT, BLOCK_FACTS, ANTI_BOT_COOKIE, CF_BARE_TEXT, classifyBlock, blockHeaders, retryAfterMs, retryUrl, startLine, IDLE_LINE, configAppears, nonceOf, Agent, controlPlane, connect, scanTarget, sameDocument, inject, inMainWorld, siteOf, DEFAULT_WAIT, WIDGET_CLICK_WAIT_MS, MOVE_AFTER, injectRecaptcha, injectTurnstile,
  CARRY_TYPES, CARRY_MS, READY_WAIT_MS, READY_HOLD_MS, SOLVE_CALL_MS, carryKey, frameNow,
  CF_FRAME, CAPTCHA_FRAME, TS_SITEKEY, CLICKS_PER_PAGE, CLICK_HOUR, CLICK_SITE_HOUR, checkboxOf, held, path, startPoint, offBox, xdoPath, TRACK, wmTakesPresses,
  SLIDE_PATH, DD_FRAME_PATH, SLIDE_HOUR, SLIDE_SITE_HOUR, slideFrameOf, sliderOf, dragPath,
  PLATFORM_SWITCHES, IDENTITY_FIELDS, platformSignal, refusedAgain, withIdentity, identityOf, currentFp, applyPlatformInGuest, readPlatformState, ddCheckFrame };
if (require.main === module) main(process.argv.slice(2)).catch((e) => { console.log('[pt-captcha]', e.message); process.exit(1); });
