// First-page block recovery's classifier (guest/captcha-agent.cjs classifyBlock) on the responses and
// pages the wall probe recorded on Dev, 2026-12-06 (managed US exit, camouflage, captcha auto:
// sbx-bench walls.ts dev-brightdata-r1 and the wallprobe rows taken for this change). Headers are the
// main document's as Chromium reported them; `facts` is what the agent reads from the DOM.

import { describe, expect, test } from 'bun:test';

type Doc = { status: number; headers: Record<string, string> } | null;
type Facts = { status?: number; title?: string; text?: string; url?: string; px?: boolean; dd?: { rt?: string | null; t?: string | null; frame?: string } | null };
const agent = require('./captcha-agent.cjs') as {
  classifyBlock: (doc: Doc, facts: Facts, opts?: { px?: boolean; cf?: boolean }) => { signal: string; action: string; t?: string | null; retryAfterMs?: number | null } | null;
  blockHeaders: (h: Record<string, string>) => Record<string, string>;
  retryAfterMs: (v: unknown, now?: number) => number | null;
};
const { classifyBlock, blockHeaders, retryAfterMs } = agent;

// ── recorded ──
// yelp.com/search through the managed US exit: DataDome's 403 with its device check (rt 'i'),
// whose frame turned into DataDome's CAPTCHA (t=fe) 6-7 s later (6 of 6 rows).
const YELP_DOC: Doc = { status: 403, headers: blockHeaders({ server: 'DataDome', 'x-datadome': 'protected', 'x-dd-b': '3', 'content-type': 'text/html;charset=utf-8' }) };
const YELP_FACTS: Facts = { status: 403, title: 'yelp.com', text: 'Please enable JS and disable any ad blocker', dd: { rt: 'i', t: null } };
// ebay.com/sch through the managed US exit: Akamai's edge 403 (12 of 12 rows).
const EBAY_DOC: Doc = { status: 403, headers: blockHeaders({ Server: 'AkamaiGHost', 'X-Akamai-Transformed': '0 - 0 -', 'x-cdn': 'Akamai', 'content-type': 'text/html' }) };
const EBAY_FACTS: Facts = { status: 403, title: 'Error Page | eBay',
  text: 'SORRY Something went wrong on our end 0.16132817.1796582038.76a7f4e Please go back and try again. Copyright © 1995-2026 eBay Inc. All Rights Reserved.' };
// reddit.com: the CAPTCHA solved, then the form's post (?captcha=1) answered 429 with Retry-After: 0.
const REDDIT_429: Doc = { status: 429, headers: blockHeaders({ server: 'snooserv', 'retry-after': '0', 'content-type': 'text/html' }) };
const REDDIT_429_FACTS: Facts = { status: 429, title: 'Too Many Requests', text: 'whoa there, pardner! Reddit\'s awesome and all, but you may have a bit of a problem.' };
// glassdoor.com and newegg.com: Cloudflare's challenge page.
const CF_DOC: Doc = { status: 403, headers: blockHeaders({ server: 'cloudflare', 'cf-mitigated': 'challenge', 'cf-ray': '9a0b' }) };

describe('the block classes on the recorded walls', () => {
  test('Yelp: DataDome\'s device check first (wait), then its CAPTCHA frame (t=fe): a challenge for the solver, not a ban', () => {
    expect(classifyBlock(YELP_DOC, YELP_FACTS)).toEqual({ signal: 'datadome_interstitial', action: 'wait', t: null });
    expect(classifyBlock(YELP_DOC, { ...YELP_FACTS, dd: { rt: 'i', t: 'fe', frame: 'captcha' } })).toEqual({ signal: 'datadome_challenge', action: 'solver', t: 'fe' });
  });

  test('DataDome t=bv (a banned visitor) is a switch of the exit, wherever t is read from', () => {
    expect(classifyBlock(YELP_DOC, { ...YELP_FACTS, dd: { rt: 'c', t: 'bv' } })).toEqual({ signal: 'datadome_banned', action: 'switch', t: 'bv' });
    expect(classifyBlock(YELP_DOC, { ...YELP_FACTS, dd: { rt: 'i', t: 'bv', frame: 'captcha' } })).toEqual({ signal: 'datadome_banned', action: 'switch', t: 'bv' });
    // DataDome's answer with nothing in it to pass.
    expect(classifyBlock(YELP_DOC, { status: 403, title: 'yelp.com', text: '' })).toEqual({ signal: 'datadome_banned', action: 'switch', t: null });
  });

  test('eBay: Akamai\'s edge 403 is a switch; the server header is matched in any case', () => {
    expect(EBAY_DOC!.headers.server).toBe('AkamaiGHost');
    expect(classifyBlock(EBAY_DOC, EBAY_FACTS)).toEqual({ signal: 'akamai_edge', action: 'switch' });
    expect(classifyBlock(EBAY_DOC, { status: 403, title: 'Access Denied', text: 'You don\'t have permission to access "http://www.example.com/" on this server. Reference #18.1a2b3c4d' }))
      .toEqual({ signal: 'akamai_edge', action: 'switch' });
  });

  test('Reddit: a 429 is a retry, with Retry-After as ms (0 here)', () => {
    expect(classifyBlock(REDDIT_429, REDDIT_429_FACTS)).toEqual({ signal: 'rate_limited', action: 'retry', retryAfterMs: 0 });
  });

  test('Cloudflare\'s challenge page (cf-mitigated: challenge) is the CAPTCHA ladder\'s', () => {
    expect(classifyBlock(CF_DOC, { status: 403, title: 'Just a moment...', text: 'www.glassdoor.com Performing security verification' }))
      .toEqual({ signal: 'cloudflare_challenge', action: 'solver' });
  });
});

describe('pages that are not these blocks', () => {
  test('the pages that loaded: Target, Newegg (Cloudflare without a challenge), Walmart (Akamai 200), Reddit\'s CAPTCHA page (200)', () => {
    expect(classifyBlock({ status: 200, headers: {} }, { status: 200, title: '"lego star wars" : Target', text: 'skip to main content' })).toBeNull();
    expect(classifyBlock({ status: 200, headers: blockHeaders({ server: 'cloudflare', 'cf-ray': 'x' }) }, { status: 200, title: 'GeForce RTX 5070 | Newegg' })).toBeNull();
    expect(classifyBlock({ status: 200, headers: blockHeaders({ 'x-akamai-transformed': '9 - 0 pmb=mRUM,1' }) }, { status: 200, title: 'instant pot - Walmart.com' })).toBeNull();
    expect(classifyBlock({ status: 200, headers: blockHeaders({ server: 'snooserv', 'retry-after': '0' }) }, { status: 200, title: 'Reddit - Prove your humanity' })).toBeNull();
  });

  test('a 403 alone is not a block of the exit: Yelp\'s deny on the datacenter address (Varnish), Cloudflare\'s plain 403, a sign-in wall on Akamai', () => {
    expect(classifyBlock({ status: 403, headers: blockHeaders({ server: 'Varnish' }) }, { status: 403, title: 'www.yelp.com', text: 'Access to www.yelp.com was denied You don\'t have authorization to view this page. HTTP ERROR 403' })).toBeNull();
    expect(classifyBlock({ status: 403, headers: blockHeaders({ server: 'cloudflare', 'cf-ray': 'x' }) }, { status: 403, title: '', text: 'Forbidden' })).toBeNull();
    expect(classifyBlock({ status: 403, headers: blockHeaders({ server: 'AkamaiGHost' }) }, { status: 403, title: 'Sign in', text: 'Please sign in to continue' })).toBeNull();
  });

  test('a page quoting a block message, served 200 or by another server, is not a block', () => {
    expect(classifyBlock({ status: 200, headers: blockHeaders({ server: 'nginx' }) }, { status: 200, title: 'Access Denied: a story', text: 'Something went wrong on our end' })).toBeNull();
    expect(classifyBlock({ status: 403, headers: blockHeaders({ server: 'nginx' }) }, { status: 403, title: 'Access Denied', text: 'Something went wrong' })).toBeNull();
    // DataDome's parameters on a page that loaded (200): not its block.
    expect(classifyBlock({ status: 200, headers: {} }, { status: 200, title: 'x', dd: { rt: 'c', t: 'bv' } })).toBeNull();
  });

  test('with no response seen (the agent attached late), only what the DOM proves counts', () => {
    expect(classifyBlock(null, { ...YELP_FACTS, dd: { rt: 'c', t: 'bv' } })).toEqual({ signal: 'datadome_banned', action: 'switch', t: 'bv' });
    // Akamai's server header is not in the DOM: no switch on the text alone.
    expect(classifyBlock(null, EBAY_FACTS)).toBeNull();
    expect(classifyBlock(null, {})).toBeNull();
  });
});

describe('headers and Retry-After', () => {
  test('only the headers a class reads are kept, lower-cased', () => {
    expect(blockHeaders({ Server: 'AkamaiGHost', 'X-DataDome': 'protected', 'CF-Mitigated': 'challenge', 'Retry-After': '30', 'Set-Cookie': 'a=b', 'x-dd-b': '3' }))
      .toEqual({ server: 'AkamaiGHost', 'x-datadome': 'protected', 'cf-mitigated': 'challenge', 'retry-after': '30' });
  });

  test('Retry-After in seconds or as an HTTP date; anything else is none', () => {
    const now = Date.parse('2026-12-06T18:34:11Z');
    expect(retryAfterMs('0', now)).toBe(0);
    expect(retryAfterMs('120', now)).toBe(120_000);
    expect(retryAfterMs('Sun, 06 Dec 2026 18:34:41 GMT', now)).toBe(30_000);
    expect(retryAfterMs('Sun, 06 Dec 2026 18:00:00 GMT', now)).toBe(0);
    expect(retryAfterMs(undefined, now)).toBeNull();
    expect(retryAfterMs('soon', now)).toBeNull();
  });
});

// walmart.com/search through a refused exit (Dev, 2026-12-06 dev-recover-r1, 2 of 6 rows): 307 to /blocked, which
// answers 200 "Robot or human?" with PerimeterX's press-and-hold element and its script.
const WALMART_BLOCKED: Doc = { status: 200, headers: blockHeaders({ 'x-akamai-transformed': '9 - 0 pmb=mRUM,1', 'content-type': 'text/html' }) };
const WALMART_FACTS: Facts = { status: 200, url: 'https://www.walmart.com/blocked?url=L3NlYXJjaD9xPWluc3RhbnQrcG90&uuid=x', title: 'Robot or human?',
  text: 'Robot or human? Activate and hold the button to confirm that you\'re human. Thank You!', px: true };

// A site's home through a managed US exit PerimeterX refuses (Dev, 2026-12-17, IPRoyal 178.94.226.21; Prod us-east 2 of 2
// such exits the day before): 403 from CloudFront (an x-px-blocked header beside it), on the page's own URL, titled "Access to this
// page has been denied", its press-and-hold element and its first-party page config (blockFacts px). The site made up.
const PX_HOME_DOC: Doc = { status: 403, headers: blockHeaders({ server: 'CloudFront', 'content-type': 'text/html' }) };
const PX_HOME_FACTS: Facts = { status: 403, url: 'https://www.example.test/', title: 'Access to this page has been denied',
  text: 'Press & Hold to confirm you are a human (and not a bot). Reference ID 00000000-0000-4000-8000-000000000000', px: true };

describe('PerimeterX on the first request: the exit ladder\'s, or browserBlockPerimeterX\'s (both opts.px)', () => {
  test('its challenge on a site\'s home (403, recorded) is a switch with opts.px, and nothing without it', () => {
    expect(classifyBlock(PX_HOME_DOC, PX_HOME_FACTS, { px: true })).toEqual({ signal: 'perimeterx_block', action: 'switch' });
    expect(classifyBlock(PX_HOME_DOC, PX_HOME_FACTS, { cf: true })).toBeNull();
    expect(classifyBlock(PX_HOME_DOC, PX_HOME_FACTS)).toBeNull();
    // The same page with neither its own script nor its config (facts.px false): not PerimeterX's.
    expect(classifyBlock(PX_HOME_DOC, { ...PX_HOME_FACTS, px: false }, { px: true })).toBeNull();
    // Its config and element on a page that loaded (200): not a block.
    expect(classifyBlock({ status: 200, headers: {} }, { ...PX_HOME_FACTS, status: 200, title: 'Homes for sale' }, { px: true })).toBeNull();
  });
});

describe('PerimeterX on the first request: the exit ladder\'s only', () => {
  test('walmart.com\'s /blocked (200) and a 403 with the press-and-hold frame are a switch with the ladder', () => {
    expect(classifyBlock(WALMART_BLOCKED, WALMART_FACTS, { px: true })).toEqual({ signal: 'perimeterx_block', action: 'switch' });
    expect(classifyBlock({ status: 403, headers: {} }, { ...WALMART_FACTS, url: 'https://www.zillow.com/homes/', status: 403 }, { px: true })).toEqual({ signal: 'perimeterx_block', action: 'switch' });
  });
  test('without the ladder, or without PerimeterX\'s own script and element (facts.px), nothing', () => {
    expect(classifyBlock(WALMART_BLOCKED, WALMART_FACTS)).toBeNull();
    expect(classifyBlock(WALMART_BLOCKED, { ...WALMART_FACTS, px: false }, { px: true })).toBeNull();
    // A store page that loads PerimeterX's script on every page (200, not /blocked) is not a block.
    expect(classifyBlock(WALMART_BLOCKED, { ...WALMART_FACTS, url: 'https://www.walmart.com/search?q=instant+pot' }, { px: true })).toBeNull();
  });
});

// glassdoor.com's home through managed US exits its edge refuses (Dev, 2026-12-09, 4 of 24 IPRoyal exits, all answered
// from IAD): 403, server cloudflare, content-length 9, no cf-mitigated; the page is the bare line "Forbidden".
const CF_EDGE_DOC: Doc = { status: 403, headers: blockHeaders({ server: 'cloudflare', 'cf-ray': 'a677e6320ca2c40e-IAD', 'content-length': '9', 'content-type': 'text/plain' }) };
const CF_EDGE_FACTS: Facts = { status: 403, url: 'https://www.glassdoor.com/', title: '', text: 'Forbidden' };
// Cloudflare's own block page (WAF block, error 1020).
const CF_BLOCK_PAGE: Facts = { status: 403, url: 'https://example.com/', title: 'Attention Required! | Cloudflare',
  text: 'Please enable cookies. Sorry, you have been blocked You are unable to access example.com Why have I been blocked?' };

describe('Cloudflare\'s edge refusing the exit outright: browserBlockCloudflare only (opts.cf)', () => {
  test('Glassdoor\'s bare 403 and Cloudflare\'s block page are a switch with the grant', () => {
    expect(classifyBlock(CF_EDGE_DOC, CF_EDGE_FACTS, { cf: true })).toEqual({ signal: 'cloudflare_block', action: 'switch' });
    expect(classifyBlock(CF_EDGE_DOC, CF_BLOCK_PAGE, { cf: true })).toEqual({ signal: 'cloudflare_block', action: 'switch' });
    expect(classifyBlock(CF_EDGE_DOC, { ...CF_EDGE_FACTS, text: 'error code: 1020' }, { cf: true })).toEqual({ signal: 'cloudflare_block', action: 'switch' });
  });

  test('without the grant (or with the ladder alone) nothing, as before', () => {
    expect(classifyBlock(CF_EDGE_DOC, CF_EDGE_FACTS)).toBeNull();
    expect(classifyBlock(CF_EDGE_DOC, CF_EDGE_FACTS, { px: true })).toBeNull();
    expect(classifyBlock(CF_EDGE_DOC, CF_BLOCK_PAGE, { cf: false })).toBeNull();
  });

  test('with the grant, Cloudflare\'s challenge stays the CAPTCHA ladder\'s, and a site\'s own 403 or another server\'s is no refusal', () => {
    expect(classifyBlock(CF_DOC, { status: 403, title: 'Just a moment...', text: 'www.glassdoor.com Performing security verification' }, { cf: true }))
      .toEqual({ signal: 'cloudflare_challenge', action: 'solver' });
    // A sign-in wall behind Cloudflare has a title; a longer page is the site's own.
    expect(classifyBlock(CF_EDGE_DOC, { status: 403, title: 'Sign in', text: 'Please sign in to continue' }, { cf: true })).toBeNull();
    expect(classifyBlock(CF_EDGE_DOC, { status: 403, title: '', text: 'x'.repeat(65) }, { cf: true })).toBeNull();
    expect(classifyBlock({ status: 403, headers: blockHeaders({ server: 'nginx' }) }, CF_EDGE_FACTS, { cf: true })).toBeNull();
    // Not a 403, or no response seen (the server is not in the DOM): nothing.
    expect(classifyBlock({ ...CF_EDGE_DOC!, status: 200 }, { ...CF_EDGE_FACTS, status: 200 }, { cf: true })).toBeNull();
    expect(classifyBlock(null, CF_EDGE_FACTS, { cf: true })).toBeNull();
  });
});
