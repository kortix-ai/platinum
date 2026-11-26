// platinum.dev/cm/<id>, rendered: where the card comes from (the API, else the printed
// table, else the 404), what the page offers (and how CM_BOOKING_URL changes it), and the
// scan record it sends after the response. The page runs for real; only the request
// (next/headers), after() (next/server) and the network (fetch) are stand-ins.
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

const realHeaders = await import('next/headers');
const realServer = await import('next/server');
let reqHeaders = new Headers();
const later = [];
mock.module('next/headers', () => ({ ...realHeaders, headers: async () => reqHeaders }));
mock.module('next/server', () => ({ ...realServer, after: (fn) => { later.push(fn); } }));

const { default: CmPage, generateMetadata } = await import('../app/cm/[id]/page.tsx');
const { POST: choicePost } = await import('../app/cm/[id]/choice/route.ts');
const { CM_LINKS } = await import('../lib/cm-links.ts');

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
const PRINTED = 'gs9yr6';                   // n8n, in CM_LINKS
const MADE = 'k7m2qx';                      // an admin-made card: in the API only
const MADE_CARD = { label: 'Jane at Acme', offer: 'Run your agent evals on Platinum this week.', subject: 'Acme × Platinum', body: "Let's run the evals." };
const BOOKING = 'https://calendly.com/platinum-dev/intro';

let api;            // (id) => Response | throws, for GET /v1/public/card-links/:id
let calls;
const realFetch = globalThis.fetch;
const env = { booking: process.env.CM_BOOKING_URL, slack: process.env.CM_SCAN_WEBHOOK_URL };

beforeEach(() => {
  calls = [];
  later.length = 0;
  delete process.env.CM_BOOKING_URL;
  delete process.env.CM_SCAN_WEBHOOK_URL;
  reqHeaders = new Headers({ 'user-agent': IPHONE, 'x-vercel-ip-city': 'Berlin', 'x-vercel-ip-country': 'DE', 'x-forwarded-for': '203.0.113.7' });
  api = (id) => id === MADE ? Response.json(MADE_CARD) : Response.json({ error: 'not found' }, { status: 404 });
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, method: init.method ?? 'GET', body: init.body ? String(init.body) : null, cache: init.cache });
    const m = /\/v1\/public\/card-links\/([^/]+)(\/scan)?$/.exec(u);
    if (m && m[2]) return new Response(JSON.stringify({ recorded: true }), { status: 202 });
    if (m) return api(m[1]);
    return new Response('ok');
  };
});
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const [k, v] of [['CM_BOOKING_URL', env.booking], ['CM_SCAN_WEBHOOK_URL', env.slack]]) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

// A server render has no window; another test file in the same run may leave a DOM global behind, and
// next/image then resolves its src against that window's location.
async function render(id) {
  const w = globalThis.window;
  delete globalThis.window;
  let html;
  try {
    html = renderToStaticMarkup(await CmPage({ params: Promise.resolve({ id }) }));
  } finally {
    if (w !== undefined) globalThis.window = w;
  }
  await Promise.all(later.splice(0).map((fn) => fn()));
  return html;
}
const scans = () => calls.filter((c) => c.method === 'POST' && c.url.endsWith('/scan'));
const notFound = (p) => p.then(() => 'rendered', (e) => String(e?.digest ?? e?.message));

test('a printed card: its headline and line, Book a call and Email us, then the quickstart and the dashboard', async () => {
  const html = await render(PRINTED);
  expect(html).toContain('>For n8n</span>');
  expect(html).toContain('Your AI Assistant’s sandboxes.</span>');
  expect(html).toContain('less than Daytona’s on-demand list');
  // The booking page comes from copy.md (lib/cm-links.ts CM_BOOKING) when CM_BOOKING_URL is unset.
  expect(html).toContain('<a data-cm-choice="book" class="pt-cm-act primary" href="https://cal.com/vukasin-kubet-zyw2ws/platinum-intro?utm_source=card&amp;utm_content=cm_gs9yr6">');
  expect(html).toContain('<a data-cm-choice="email" class="pt-cm-act" href="mailto:hello@platinum.dev?subject=n8n%20%C3%97%20Platinum');
  expect(html).toContain('>Or start on your own</p><div class="pt-frame">');
  expect(html).toContain('<a data-cm-choice="self" class="pt-cta-quiet pt-cm-dash" href="/dashboard?ref=cm_gs9yr6">Open the dashboard →</a>');
  expect(html).toContain('<a href="/privacy" class="hit-area-y-3 hit-area-x-2">Privacy</a>');
  expect(html).toContain('by <a href="https://kortix.com" target="_blank" rel="noopener noreferrer" class="hit-area-y-3 hit-area-x-2">Kortix</a>');
  expect(html).not.toContain('This link is unique');
  expect(html).not.toContain('http-equiv="refresh"');
  const at = (s) => html.indexOf(s);
  expect(at('data-cm-choice="book"')).toBeLessThan(at('data-cm-choice="email"'));
  expect(at('data-cm-choice="email"')).toBeLessThan(at('Or start on your own'));
  expect(at('Or start on your own')).toBeLessThan(at('Open the dashboard'));
});

test('CM_BOOKING_URL overrides the printed booking page', async () => {
  process.env.CM_BOOKING_URL = BOOKING;
  const html = await render(PRINTED);
  expect(html).toContain(`<a data-cm-choice="book" class="pt-cm-act primary" href="${BOOKING}?utm_source=card&amp;utm_content=cm_gs9yr6">`);
});

test('a booking URL that is not https is ignored: no call cell, Email us becomes the filled one', async () => {
  for (const bad of ['http://calendly.com/x', 'javascript:alert(1)', 'calendly.com/x', '   ', 'https://user:pw@calendly.com/x']) {
    process.env.CM_BOOKING_URL = bad;
    const html = await render(PRINTED);
    expect(`${bad} ${html.includes('data-cm-choice="book"')} ${html.includes('class="pt-cm-act primary" href="mailto:')}`).toBe(`${bad} false true`);
  }
});

test('an admin-made card comes from the API and its open is recorded after the response, coarse fields only', async () => {
  const html = await render(MADE);
  expect(html).toContain(MADE_CARD.offer);
  expect(html).toContain('href="/dashboard?ref=cm_k7m2qx"');
  const read = calls.find((c) => c.method === 'GET');
  expect(read.url).toBe(`https://api.platinum.dev/v1/public/card-links/${MADE}`);
  expect(read.cache).toBe('no-store');
  const s = scans();
  expect(s.length).toBe(1);
  expect(s[0].url).toBe(`https://api.platinum.dev/v1/public/card-links/${MADE}/scan`);
  expect(JSON.parse(s[0].body)).toEqual({ device: 'iPhone', city: 'Berlin', country: 'DE' });
  expect(s[0].body).not.toContain('203.0.113.7');
  expect(s[0].body).not.toContain('Mozilla');
  expect((await generateMetadata({ params: Promise.resolve({ id: MADE }) })).title).toEqual({ absolute: 'Platinum' });   // not "Platinum — Platinum"
});

test('a printed card the API has no row for, or cannot answer, falls back to the printed text and never 404s', async () => {
  for (const down of [
    () => Response.json({ error: 'not found' }, { status: 404 }),
    () => new Response('bad gateway', { status: 502 }),
    () => Response.json({ unexpected: true }),
    () => { throw new TypeError('fetch failed'); },
  ]) {
    api = down;
    const html = await render(PRINTED);
    expect(html).toContain('>Open the dashboard →</a>');
    expect(html).toContain('subject=n8n%20%C3%97%20Platinum');
  }
  // The printed card is not in the API, so its opens are not recorded there.
  expect(scans().length).toBe(0);
});

test('the API text wins over the printed text for an id it knows', async () => {
  api = (id) => Response.json({ ...MADE_CARD, label: 'n8n', offer: 'An edited offer for n8n.' });
  const html = await render(PRINTED);
  expect(html).toContain('An edited offer for n8n.');
  expect(scans().length).toBe(1);
});

test('an id nobody made or printed is the 404, whether the API says so or is down', async () => {
  expect(await notFound(render('zzzzzz'))).toContain('404');
  api = () => { throw new TypeError('fetch failed'); };
  expect(await notFound(render(MADE))).toContain('404');
  expect(await notFound(render('ABCDEF'))).toContain('404');
  expect(calls.filter((c) => c.url.includes('/ABCDEF')).length).toBe(0);
  expect((await generateMetadata({ params: Promise.resolve({ id: 'zzzzzz' }) })).title).toBe('Page not found');
});

test('a bot or a prefetch records nothing', async () => {
  reqHeaders = new Headers({ 'user-agent': 'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)' });
  await render(MADE);
  reqHeaders = new Headers({ 'user-agent': IPHONE, 'sec-purpose': 'prefetch' });
  await render(MADE);
  expect(scans().length).toBe(0);
});

test('the choice beacon answers 204 at once and records the choice after it, for a known card only', async () => {
  const beacon = (id, body, ua = IPHONE) => choicePost(
    new Request(`https://platinum.dev/cm/${id}/choice`, { method: 'POST', body, headers: { 'user-agent': ua, 'x-vercel-ip-city': 'Berlin', 'x-vercel-ip-country': 'DE' } }),
    { params: Promise.resolve({ id }) });
  const r = await beacon(MADE, 'book');
  expect(r.status).toBe(204);
  expect(scans().length).toBe(0);                     // nothing before the response
  await Promise.all(later.splice(0).map((fn) => fn()));
  expect(scans().map((c) => JSON.parse(c.body))).toEqual([{ device: 'iPhone', city: 'Berlin', country: 'DE', choice: 'book' }]);

  for (const [id, body, ua] of [[MADE, 'open', IPHONE], [MADE, '', IPHONE], ['ABCDEF', 'book', IPHONE], [MADE, 'email', 'curl/8.5.0']]) {
    expect((await beacon(id, body, ua)).status).toBe(204);
  }
  expect(later.length).toBe(0);                       // nothing scheduled for any of those
  await beacon(PRINTED, 'email');                     // a printed card the API does not know: no record
  await Promise.all(later.splice(0).map((fn) => fn()));
  expect(scans().length).toBe(1);
});
