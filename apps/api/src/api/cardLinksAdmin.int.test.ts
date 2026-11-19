// QR card links against a REAL Postgres: the admin surface (create, import,
// disable, scans, each with its synchronous audit row) and the public pair the
// web page calls (read, scan record). Each test makes its own cards; afterAll
// deletes them (scans first, they reference the card).
import { expect, beforeAll, afterAll, test } from 'bun:test';
import type postgres from 'postgres';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { CARD_LINK_ID_RE, SCANS_PER_MINUTE, generateCardLinkId } from '../cardLinks';

const { cardLinksAdminRoute, cardLinksPublicRoute } = await import('./cardLinksAdmin');

let pg: ReturnType<typeof postgres> | null = null;
const IDS: string[] = [];

const app = new Hono<{ Variables: { auth: any } }>();
app.use('/internal/*', async (c, next) => {
  c.set('auth', { role: 'admin', userId: 'usr_test_cardlinks', apiKeyId: null, orgId: null });
  await next();
});
app.route('/internal/admin/card-links', cardLinksAdminRoute);
app.route('/v1/public/card-links', cardLinksPublicRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));

const json = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  app.request(path, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

// A fresh id each run, recorded for cleanup.
function freshId(): string {
  const id = generateCardLinkId();
  IDS.push(id);
  return id;
}

async function create(body: Record<string, unknown>) {
  const res = await json('POST', '/internal/admin/card-links', body);
  const j = await res.json() as any;
  if (j?.card_link?.id) IDS.push(j.card_link.id);
  return { res, j };
}

const auditRows = async (action: string, id: string) =>
  await pg!`SELECT actor_user_id, metadata FROM audit_events WHERE action = ${action} AND resource_id = ${id}` as any[];

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
});

afterAll(async () => {
  if (!pg) return;
  if (IDS.length) {
    await pg`DELETE FROM card_link_scans WHERE link_id = ANY(${IDS})`;
    await pg`DELETE FROM card_links WHERE id = ANY(${IDS})`;
    await pg`DELETE FROM audit_events WHERE resource_type = 'card_link' AND (resource_id = ANY(${IDS}) OR resource_id = 'import')`;
  }
  await pg.end();
});

dbTest('create draws an unused id in the alphabet, defaults the subject, and audits before it answers', async () => {
  const { res, j } = await create({ label: 'Acme', offer: 'Run one Acme workload on Platinum.', notes: 'met at the meetup' });
  expect(res.status, JSON.stringify(j)).toBe(201);
  const l = j.card_link;
  expect(l.id).toMatch(CARD_LINK_ID_RE);
  expect(l).toMatchObject({
    label: 'Acme', offer: 'Run one Acme workload on Platinum.', subject: 'Acme × Platinum', body: '',
    notes: 'met at the meetup', enabled: true, created_by: 'usr_test_cardlinks', scan_count: 0, last_scan_at: null,
  });
  const audits = await auditRows('card_link.created', l.id);
  expect(audits.length).toBe(1);
  expect(audits[0].actor_user_id).toBe('usr_test_cardlinks');
  expect(audits[0].metadata).toMatchObject({ custom_id: false, label: 'Acme' });

  const list = await (await json('GET', '/internal/admin/card-links')).json() as any;
  const row = list.card_links.find((r: any) => r.id === l.id);
  expect(row).toMatchObject({ id: l.id, scan_count: 0, last_scan_at: null, enabled: true });
});

dbTest('a custom id must be in the alphabet and unused', async () => {
  const id = freshId();
  const ok = await create({ id, label: 'Custom', offer: 'Try one of your workloads on Platinum.', subject: 'S', body: 'B' });
  expect(ok.res.status).toBe(201);
  expect(ok.j.card_link).toMatchObject({ id, subject: 'S', body: 'B' });
  expect((await auditRows('card_link.created', id))[0].metadata).toMatchObject({ custom_id: true });

  const again = await create({ id, label: 'Again', offer: 'x' });
  expect(again.res.status).toBe(409);
  expect(again.j.code).toBe('id_taken');
  for (const bad of ['ABCDEF', 'abcde', 'abcdef1', 'o0l1ab', 'ab/cde']) {
    const r = await create({ id: bad, label: 'Bad', offer: 'x' });
    expect(`${bad} ${r.res.status} ${r.j.code}`).toBe(`${bad} 400 invalid_id`);
  }
  const missing = await create({ label: '', offer: 'x' });
  expect(missing.res.status).toBe(400);
});

dbTest('import loads printed cards with their exact text and is idempotent', async () => {
  const a = freshId();
  const b = freshId();
  const links = [
    { id: a, label: 'n8n', offer: "Move the AI Assistant's sandboxes to Platinum. You won't pay twice while you switch.", subject: 'n8n × Platinum', body: "Let's move the AI Assistant's sandboxes to Platinum." },
    { id: b, label: 'Dust', offer: 'Run one long Dust task on Platinum.', subject: 'Dust × Platinum', body: "Let's run one long Dust task on Platinum." },
  ];
  const first = await json('POST', '/internal/admin/card-links/import', { links });
  expect(first.status).toBe(200);
  expect(await first.json()).toEqual({ imported: [a, b].sort(), existing: 0 });

  // Changed text for an existing id is NOT applied: an import never rewrites a card.
  const second = await json('POST', '/internal/admin/card-links/import', { links: [{ ...links[0], offer: 'Something else.' }, links[1]] });
  expect(await second.json()).toEqual({ imported: [], existing: 2 });
  const [row] = await pg!`SELECT label, offer, subject, body, enabled FROM card_links WHERE id = ${a}` as any[];
  expect(row).toEqual({ label: links[0].label, offer: links[0].offer, subject: links[0].subject, body: links[0].body, enabled: true });

  const dup = await json('POST', '/internal/admin/card-links/import', { links: [links[0], links[0]] });
  expect(dup.status).toBe(400);
  const badId = await json('POST', '/internal/admin/card-links/import', { links: [{ ...links[0], id: 'zzzzz0' }] });
  expect(badId.status).toBe(400);
  const audits = await pg!`SELECT metadata FROM audit_events WHERE action = 'card_link.imported' AND resource_id = 'import' ORDER BY created_at` as any[];
  expect(audits.some((r: any) => JSON.stringify(r.metadata.imported) === JSON.stringify([a, b].sort()))).toBe(true);
});

dbTest('the public read returns only label, offer, subject and body for an enabled card', async () => {
  const { j } = await create({ label: 'Pub', offer: 'Try one of your workloads on Platinum.', body: 'Hi', notes: 'private context' });
  const id = j.card_link.id;
  const res = await app.request(`/v1/public/card-links/${id}`);
  expect(res.status).toBe(200);
  expect(res.headers.get('cache-control')).toBe('no-store');
  expect(await res.json()).toEqual({ label: 'Pub', offer: 'Try one of your workloads on Platinum.', subject: 'Pub × Platinum', body: 'Hi' });
  const unknown = freshId();
  expect((await app.request(`/v1/public/card-links/${unknown}`)).status).toBe(404);
});

dbTest('a scan writes one coarse row and counts it; it stores no IP and no User-Agent', async () => {
  const { j } = await create({ label: 'Scan', offer: 'Try one of your workloads on Platinum.' });
  const id = j.card_link.id;
  const res = await json('POST', `/v1/public/card-links/${id}/scan`, { device: 'iPhone', city: 'Berlin', country: 'DE', ip: '203.0.113.7' },
    { 'x-forwarded-for': '203.0.113.7', 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X)' });
  expect(res.status).toBe(202);
  expect(await res.json()).toEqual({ recorded: true });
  // An address smuggled in as the place, and a User-Agent as the device, are dropped.
  await json('POST', `/v1/public/card-links/${id}/scan`, { device: 'Mozilla/5.0 (X11)', city: '203.0.113.7', country: '2001:db8::1' });

  const rows = await pg!`SELECT * FROM card_link_scans WHERE link_id = ${id} ORDER BY scanned_at, id` as any[];
  expect(rows.length).toBe(2);
  expect(Object.keys(rows[0]).sort()).toEqual(['action', 'city', 'country', 'device', 'id', 'link_id', 'scanned_at']);
  expect(rows[0]).toMatchObject({ action: 'open', device: 'iPhone', city: 'Berlin', country: 'DE' });
  expect(rows[1]).toMatchObject({ action: 'open', device: 'unknown device', city: null, country: null });
  expect(JSON.stringify(rows)).not.toContain('203.0.113.7');
  expect(JSON.stringify(rows)).not.toContain('Mozilla');
  const cols = await pg!`SELECT column_name FROM information_schema.columns WHERE table_name = 'card_link_scans'` as any[];
  for (const c of cols) expect(c.column_name).not.toMatch(/ip|addr|agent|cookie|session/);

  const scans = await (await json('GET', `/internal/admin/card-links/${id}/scans`)).json() as any;
  expect(scans.card_link).toMatchObject({ id, scan_count: 2 });
  expect(scans.card_link.last_scan_at).not.toBeNull();
  expect(scans.scans.map((s: any) => s.device).sort()).toEqual(['iPhone', 'unknown device']);
  expect(Object.keys(scans.scans[0]).sort()).toEqual(['action', 'city', 'country', 'device', 'id', 'scanned_at']);
});

// Both versions answer the chunked body 413; what differs is how much the
// anonymous route held first. The old c.req.text() buffered the whole body.
test('the public scan reads its body through the counted reader, never c.req.text()', async () => {
  const src = await Bun.file(new URL('./cardLinksAdmin.ts', import.meta.url)).text();
  expect(src).not.toContain('c.req.text()');
  expect(src).toContain('readTextCapped(c.req.raw, MAX_SCAN_BODY)');
});

dbTest('a chunked scan body with no Content-Length is cut at 2 KiB, never buffered whole', async () => {
  const { j } = await create({ label: 'Chunked', offer: 'Try one of your workloads on Platinum.' });
  const id = j.card_link.id;
  // 64 KiB in 1 KiB chunks and no Content-Length: the old header check passed
  // it and c.req.text() buffered the lot (up to Bun's 128 MiB) before refusing.
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(ctl) {
      if (sent >= 64) return ctl.close();
      sent++;
      ctl.enqueue(new TextEncoder().encode(' '.repeat(1024)));
    },
  });
  const res = await app.request(`/v1/public/card-links/${id}/scan`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body, duplex: 'half',
  } as RequestInit);
  expect(res.status).toBe(413);
  expect(await res.json()).toEqual({ error: 'body too large', code: 'too_large' });
  const rows = await pg!`SELECT count(*)::int AS n FROM card_link_scans WHERE link_id = ${id}` as any[];
  expect(rows[0].n).toBe(0);
  // An ordinary scan right after still records.
  expect((await json('POST', `/v1/public/card-links/${id}/scan`, { device: 'iPhone' })).status).toBe(202);
});

dbTest('a choice the person clicked is its own record and does not count as an open', async () => {
  const { j } = await create({ label: 'Pick', offer: 'Try one of your workloads on Platinum.' });
  const id = j.card_link.id;
  await json('POST', `/v1/public/card-links/${id}/scan`, { device: 'iPhone', city: 'Berlin', country: 'DE' });
  const before = (await (await json('GET', `/internal/admin/card-links/${id}/scans`)).json() as any).card_link.last_scan_at;
  for (const choice of ['book', 'email', 'self']) {
    const r = await json('POST', `/v1/public/card-links/${id}/scan`, { device: 'iPhone', city: 'Berlin', country: 'DE', choice });
    expect(r.status).toBe(202);
  }
  // An unknown choice is refused, never counted as an open.
  const bogus = await json('POST', `/v1/public/card-links/${id}/scan`, { device: 'iPhone', choice: 'open' });
  expect(bogus.status).toBe(400);
  const scans = await (await json('GET', `/internal/admin/card-links/${id}/scans`)).json() as any;
  expect(scans.card_link.scan_count).toBe(1);
  expect(scans.card_link.last_scan_at).toEqual(before);
  expect(scans.scans.map((s: any) => s.action).sort()).toEqual(['book', 'email', 'open', 'self']);
});

dbTest(`a card records at most ${SCANS_PER_MINUTE} scans a minute, even when they race`, async () => {
  const { j } = await create({ label: 'Cap', offer: 'Try one of your workloads on Platinum.' });
  const id = j.card_link.id;
  // Keep the burst inside one wall-clock minute.
  const [{ s }] = await pg!`SELECT extract(second FROM now())::float AS s` as any[];
  if (s > 55) await Bun.sleep((61 - s) * 1000);
  const answers = await Promise.all(Array.from({ length: 10 }, async () => {
    const r = await json('POST', `/v1/public/card-links/${id}/scan`, { device: 'Mac' });
    return { status: r.status, body: await r.json() as any };
  }));
  expect(answers.every((a) => a.status === 202)).toBe(true);
  expect(answers.filter((a) => a.body.recorded === true).length).toBe(SCANS_PER_MINUTE);
  expect(answers.filter((a) => a.body.reason === 'capped').length).toBe(10 - SCANS_PER_MINUTE);
  const [row] = await pg!`SELECT scan_count, (SELECT count(*)::int FROM card_link_scans WHERE link_id = ${id}) AS n FROM card_links WHERE id = ${id}` as any[];
  expect(row).toEqual({ scan_count: SCANS_PER_MINUTE, n: SCANS_PER_MINUTE });

  // The next minute opens a new window.
  await pg!`UPDATE card_links SET scan_window_start = scan_window_start - interval '1 minute' WHERE id = ${id}`;
  const next = await json('POST', `/v1/public/card-links/${id}/scan`, { device: 'Mac' });
  expect(await next.json()).toEqual({ recorded: true });
}, 30_000);   // the wait for a fresh minute alone can be ~6 s (start at :55-:59): over bun's 5 s default before a request

dbTest('disable stops the public read and the scan record, keeps the row, and audits', async () => {
  const { j } = await create({ label: 'Off', offer: 'Try one of your workloads on Platinum.' });
  const id = j.card_link.id;
  const res = await json('POST', `/internal/admin/card-links/${id}/disable`);
  expect(res.status).toBe(200);
  const off = (await res.json() as any).card_link;
  expect(off.enabled).toBe(false);
  expect(off.disabled_at).not.toBeNull();
  expect((await auditRows('card_link.disabled', id)).length).toBe(1);

  expect((await app.request(`/v1/public/card-links/${id}`)).status).toBe(404);
  const scan = await json('POST', `/v1/public/card-links/${id}/scan`, { device: 'iPhone' });
  expect(scan.status).toBe(404);
  const [{ n }] = await pg!`SELECT count(*)::int AS n FROM card_link_scans WHERE link_id = ${id}` as any[];
  expect(n).toBe(0);

  // Disabling twice keeps the first disabled_at; an unknown id is a 404.
  const again = await (await json('POST', `/internal/admin/card-links/${id}/disable`)).json() as any;
  expect(again.card_link.disabled_at).toEqual(off.disabled_at);
  expect((await json('POST', `/internal/admin/card-links/${freshId()}/disable`)).status).toBe(404);
  expect((await json('GET', `/internal/admin/card-links/${freshId()}/scans`)).status).toBe(404);
});
