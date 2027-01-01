// A HANDOFF CLOSES THE BROWSER'S DIRECT SOCKETS FIRST (directClose.ts), against a real Postgres and
// a fake host edge that checks the claim with the edge's own verifier.
//
// startHandoff's order is pinned at the bottom: the close comes after the handoff's row (so no new
// admission passes) and before the captcha hold, the recorder and the person's input, and a close
// the edge did not confirm fails the start.
import { expect, beforeAll, afterAll, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type postgres from 'postgres';

process.env.EDGE_HMAC_SECRET ??= 'direct-close-int-' + 'x'.repeat(40);

const { dbTest, intPg, DB_READY } = await import('./test/integration');
const { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } = await import('./test/factories');
const { closeDirectForHandoff, markDirectHost, DIRECT_CLOSE_BLOCK_MS, DIRECT_HOST_MARK_PREFIX } = await import('./directClose');
const { verifyDirectClose, DIRECT_CONTROL_HOST, DIRECT_CLOSE_HEADER } = await import('../../edge/src/directRouting');

let pg: ReturnType<typeof postgres> | null = null;
let org = '', tpl = '', host = '', sbx = '', unplaced = '';
/** A real sandbox id shape (sbx_ + 26 Crockford base32): the claim names nothing else. */
const ulidish = () => 'sbx_01K' + Array.from({ length: 23 }, () => '0123456789ABCDEFGHJKMNPQRSTVWXYZ'[Math.floor(Math.random() * 32)]).join('');

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(2);
  org = await makeOrg(pg as any);
  tpl = await makeTemplate(pg as any);
  host = await makeHost(pg as any, { state: 'ready' });
  sbx = await makeSandbox(pg as any, { orgId: org, templateId: tpl, hostId: host }, { id: ulidish() });
  unplaced = await makeSandbox(pg as any, { orgId: org, templateId: tpl, hostId: null });
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM region_state WHERE key = ${DIRECT_HOST_MARK_PREFIX + host}`;
  for (const id of [sbx, unplaced]) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await pg`DELETE FROM hosts WHERE id = ${host}`;
  await cleanupOrg(pg as any, org);
  await pg.end();
});

type Sent = { url: string; host: string | null; claim: string | null };
const edge = (status: number, sent: Sent[]) => (async (input: any, init?: any) => {
  const h = new Headers(init?.headers);
  sent.push({ url: String(input), host: h.get('host'), claim: h.get(DIRECT_CLOSE_HEADER) });
  return new Response('{}', { status });
}) as unknown as typeof fetch;

dbTest('a host never marked costs one read and no request; a marked one is told, with a claim the edge accepts', async () => {
  const sent: Sent[] = [];
  await pg!`DELETE FROM region_state WHERE key = ${DIRECT_HOST_MARK_PREFIX + host}`;
  expect(await closeDirectForHandoff(sbx, { fetchImpl: edge(200, sent) })).toBe('none');
  expect(await closeDirectForHandoff(unplaced, { fetchImpl: edge(200, sent) })).toBe('none');
  expect(sent).toEqual([]);
  await markDirectHost(host);
  expect(await closeDirectForHandoff(sbx, { fetchImpl: edge(200, sent) })).toBe('closed');
  expect(sent.length).toBe(1);
  expect(sent[0]!.url).toBe('http://203.0.113.97/close');
  expect(sent[0]!.host).toBe(DIRECT_CONTROL_HOST);
  const claim = await verifyDirectClose(process.env.EDGE_HMAC_SECRET!, sent[0]!.claim);
  expect(claim).toMatchObject({ s: sbx, b: DIRECT_CLOSE_BLOCK_MS });
});

dbTest('an edge that does not confirm (refuses, or is unreachable) fails the close; a stale mark names nothing', async () => {
  await markDirectHost(host);
  await expect(closeDirectForHandoff(sbx, { fetchImpl: edge(403, []) })).rejects.toThrow(/403/);
  await expect(closeDirectForHandoff(sbx, { fetchImpl: (async () => { throw new Error('ECONNREFUSED'); }) as any })).rejects.toThrow(/ECONNREFUSED/);
  await pg!`UPDATE region_state SET updated_at = now() - interval '10 minutes' WHERE key = ${DIRECT_HOST_MARK_PREFIX + host}`;
  const sent: Sent[] = [];
  expect(await closeDirectForHandoff(sbx, { fetchImpl: edge(200, sent) })).toBe('none');
  expect(sent).toEqual([]);
});

test('startHandoff: the close follows the handoff\'s row and precedes the captcha hold, the recorder and the input; an unconfirmed close fails the start', () => {
  const src = readFileSync(join(import.meta.dir, 'browsers', 'live.ts'), 'utf8');
  const fn = src.slice(src.indexOf('export async function startHandoff('));
  const at = (needle: string) => { const i = fn.indexOf(needle); expect(i, needle).toBeGreaterThan(-1); return i; };
  const close = at('await closeDirectForHandoff(sid)');
  expect(at('if (!(await insertHandoff(rec)))')).toBeLessThan(close);
  for (const later of ['captchaHold(sid', 'holdRecorder(sid', 'openHandoffInput(sid, hid)']) expect(close).toBeLessThan(at(later));
  const handler = fn.slice(close, at('captchaHold(sid'));
  expect(handler).toContain("endHandoff(sid, hid, 'failed'");
  expect(handler).toContain("throw new BrowserError(503, 'handoff_unavailable'");
});
