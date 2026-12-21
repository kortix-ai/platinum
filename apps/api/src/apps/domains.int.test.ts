// Custom domains on /v1/apps: the hostname rules, the cap, DNS verification
// and who may hold a hostname. The real routes over a real Postgres
// (apps/testRig.ts), with DNS answered by a stand-in resolver.
// Run: bun test src/apps/domains.int.test.ts
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { createSocket } from 'node:dgram';
import { Hono } from 'hono';
import { ulid } from 'ulid';
import { cleanupOrg, makeOrg } from '../test/factories';
import { url } from '../db/client';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';
import {
  MAX_CUSTOM_DOMAINS_PER_APP, MAX_HOSTNAME_LENGTH, __setDomainsDnsResolverForTests, __setDomainsDnsServersForTests, dnsInstructionsFor, normalizeCustomDomain, registerDomainRouteEvictor, verifyDomainDns,
  type DnsVerdict, type DomainsDnsResolver,
} from './domains';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
let other = '';
let otherApi: Hono<{ Variables: { auth: any } }>;

// DNS as a table: name → records. Anything absent is NXDOMAIN.
const zone = { txt: new Map<string, string[][]>(), cname: new Map<string, string[]>(), a: new Map<string, string[]>(), aaaa: new Map<string, string[]>() };
const nx = () => Promise.reject(Object.assign(new Error('queryTxt ENOTFOUND'), { code: 'ENOTFOUND' }));
/** Verifies reach the database together: TXT answers wait here until this many have asked. */
let together: { of: number; waiting: (() => void)[] } | null = null;
const gate = () => new Promise<void>((go) => {
  if (!together) return go();
  together.waiting.push(go);
  if (together.waiting.length >= together.of) { together.waiting.forEach((w) => w()); together = null; }
});
const fakeDns: DomainsDnsResolver = {
  resolveTxt: async (n) => { await gate(); return zone.txt.has(n) ? zone.txt.get(n)! : nx(); },
  resolveCname: (n) => zone.cname.has(n) ? Promise.resolve(zone.cname.get(n)!) : nx(),
  resolve4: (n) => zone.a.has(n) ? Promise.resolve(zone.a.get(n)!) : nx(),
  resolve6: (n) => zone.aaaa.has(n) ? Promise.resolve(zone.aaaa.get(n)!) : nx(),
};
const evicted: string[] = [];

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  __setDomainsDnsResolverForTests(fakeDns);
  registerDomainRouteEvictor((h) => { evicted.push(h); });
  // A second org with apps on, reaching the same routes as itself.
  other = await makeOrg(pg);
  const { K, cfgJson, setConfig } = await import('../config');
  await setConfig(K.ORG_OVERRIDES, { ...(cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) ?? {}), [other]: { apps: 20 } }, 'apps-rig');
  const { appsRoute } = await import('../api/apps');
  const { apiOnError } = await import('../apiOnError');
  otherApi = new Hono();
  otherApi.use('*', async (c, next) => { c.set('auth', { orgId: other, role: 'org', apiKeyId: null, userId: undefined }); await next(); });
  otherApi.route('/', appsRoute);
  otherApi.onError(apiOnError);
});
afterEach(() => { together = null; for (const m of Object.values(zone)) m.clear(); evicted.length = 0; });
afterAll(async () => {
  if (DB_READY) {
    __setDomainsDnsResolverForTests(null);
    await pg`DELETE FROM app_custom_domains WHERE org_id = ${other}`;
    await pg`DELETE FROM apps WHERE org_id = ${other}`;
    await rig.down();
    await cleanupOrg(pg, other);
  }
  await pg.end();
});

/** An app row, without a deploy: domains need none. */
async function mkApp(org: string): Promise<{ id: string; slug: string }> {
  const id = `app_${ulid()}`, slug = rig.slug();
  await pg`INSERT INTO apps (id, org_id, slug, source, port) VALUES (${id}, ${org}, ${slug}, ${pg.json({ kind: 'image', image: 'web:1' })}, 8080)`;
  return { id, slug };
}
const asOther = async (method: string, path: string, body?: unknown) => {
  const r = await otherApi.request(path, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: r.status, body: await r.json().catch(() => null) as any };
};
const host = (tag: string) => `${tag}-${process.pid}-${Math.random().toString(36).slice(2, 7)}.example.com`;
/** DNS that proves `d` (a domain view) and points it at its app: a CNAME to it, or its own addresses. */
function publish(d: any, by: 'cname' | 'a' | 'aaaa' = 'cname') {
  zone.txt.set(d.dns_instructions.txt.host, [['unrelated=1'], [d.dns_instructions.txt.value]]);
  if (by === 'cname') zone.cname.set(d.hostname, [`${d.dns_instructions.cname.target.toUpperCase()}.`]);
  const target = d.dns_instructions.cname.target;
  if (by === 'a') { zone.a.set(target, ['203.0.113.8', '203.0.113.7']); zone.a.set(d.hostname, ['203.0.113.7']); }
  if (by === 'aaaa') { zone.aaaa.set(target, ['2001:db8::7']); zone.aaaa.set(d.hostname, ['2001:DB8:0::0007']); }
}

describe('hostname rules', () => {
  test('canonical form: lowercase, trimmed, one trailing dot dropped, IDN as punycode', () => {
    expect(normalizeCustomDomain('  App.Example.COM.  ')).toEqual({ ok: true, hostname: 'app.example.com' });
    expect(normalizeCustomDomain('example.co.uk')).toEqual({ ok: true, hostname: 'example.co.uk' });
    expect(normalizeCustomDomain('bücher.example')).toMatchObject({ ok: false });
    expect(normalizeCustomDomain('bücher.de')).toEqual({ ok: true, hostname: 'xn--bcher-kva.de' });
  });

  test('refuses what is not a hostname', () => {
    for (const bad of [
      '', '   ', 'https://app.example.com', 'app.example.com/path', 'app.example.com?x=1', 'app.example.com:8443',
      '*.example.com', 'a b.example.com', '1.2.3.4', '::1', '[2001:db8::1]', 'under_score.example.com', 'example',
      '-lead.example.com', 'trail-.example.com', 'a..example.com', `${'a'.repeat(64)}.example.com`, `${'a.'.repeat(127)}com`,
      'example.123', 'user@example.com', 42,
    ]) expect([bad, normalizeCustomDomain(bad).ok]).toEqual([bad, false]);
  });

  test('refuses an address in disguise, a malformed xn-- name, and a name too long for its TXT record', () => {
    for (const bad of ['127.0x1', '127.0.0.0x1', '0177.1', '0x7f.0.0.1', 'xn--a.com', 'www.xn--zzzzzzzz99999.com', 'xn--.com', 'x.onion']) {
      expect([bad, normalizeCustomDomain(bad).ok]).toEqual([bad, false]);
    }
    expect(MAX_HOSTNAME_LENGTH).toBe(236);
    const long = (n: number) => `${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(n - 187)}.com`;
    expect([long(236).length, normalizeCustomDomain(long(236)).ok, normalizeCustomDomain(long(237)).ok]).toEqual([236, true, false]);
  });

  test('refuses names of ours and names no one owns', () => {
    const env = {
      PT_SBX_DOMAIN: 'sbx.acme.io', PT_APPS_DOMAIN: 'apps.acme.io', PT_PUBLIC_API_URL: 'https://api.acme.io',
      PT_API_URL: 'https://cp.acme.net:8443', PT_AUTH_BASE_URL: 'https://auth.acme.org/api/auth', PT_COOKIE_DOMAIN: '.acme.com',
      PT_API_HOST: 'cp.acme.dev:8443', PT_E2B_DOMAIN: 'compat.acme.app:9000', PT_CP_PEER_ORIGINS: 'us-east=https://us.acme.cloud:444',
    };
    for (const bad of [
      'localhost', 'x.localhost', 'printer.local', 'db.internal', 'platinum.dev', 'api.platinum.dev', 'apps.acme.io', 'x.apps.acme.io',
      'sbx.acme.io', '3000-abc.sbx.acme.io', 'api.acme.io', 'v2.api.acme.io', 'cp.acme.net', 'auth.acme.org', 'acme.com', 'www.acme.com',
      'cp.acme.dev', 'eu-west.cp.acme.dev', 'x.compat.acme.app', 'us.acme.cloud',
    ]) expect([bad, normalizeCustomDomain(bad, env).ok]).toEqual([bad, false]);
    for (const good of ['acme.io', 'www.acme.io', 'acme.net', 'shop.acme.org']) expect([good, normalizeCustomDomain(good, env).ok]).toEqual([good, true]);
  });
});

describe('what DNS must say', () => {
  const name = 'www.shop.com', target = 'shop.apps.example.net';
  const check = async (z: { txt?: string[][]; cname?: string[]; a?: string[]; aaaa?: string[] }) => {
    zone.txt.set(`_platinum-verify.${name}`, z.txt ?? [['pt-verify=tok']]);
    if (z.cname) zone.cname.set(name, z.cname);
    if (z.a) zone.a.set(name, z.a);
    if (z.aaaa) zone.aaaa.set(name, z.aaaa);
    zone.a.set(target, ['203.0.113.7', '203.0.113.8']);
    __setDomainsDnsResolverForTests(fakeDns);
    const r = await verifyDomainDns(name, 'tok', target);
    for (const m of Object.values(zone)) m.clear();
    return r.ok ? 'ok' : r.code;
  };

  test('a CNAME to exactly the app, or with none, only the app\'s own public addresses', async () => {
    expect(await check({ cname: [`${target}.`] })).toBe('ok');
    expect(await check({ a: ['203.0.113.7'] })).toBe('ok');
    // A CNAME elsewhere, even one that lands on our addresses today.
    expect(await check({ cname: ['other.example.net'], a: ['203.0.113.7'] })).toBe('dns_not_pointed');
    expect(await check({ cname: [`evil.${target}`] })).toBe('dns_not_pointed');
    // Somebody else's address, alone or beside ours.
    for (const a of [['198.51.100.9'], ['203.0.113.7', '198.51.100.9'], []]) expect([a, await check({ a })]).toEqual([a, 'dns_not_pointed']);
    expect(await check({ a: ['203.0.113.7'], aaaa: ['2001:db8::1'] })).toBe('dns_not_pointed');
  });

  test('never an address that is not public, even when the app\'s name has it too', async () => {
    for (const ip of ['127.0.0.1', '10.0.0.4', '172.16.3.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0']) {
      expect([ip, await check({ a: [ip] })]).toEqual([ip, 'dns_not_pointed']);
      zone.a.set(target, [ip]); zone.a.set(name, [ip]); zone.txt.set(`_platinum-verify.${name}`, [['pt-verify=tok']]);
      expect((await verifyDomainDns(name, 'tok', target)).ok).toBe(false);
    }
    for (const ip of ['::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1']) expect([ip, await check({ aaaa: [ip] })]).toEqual([ip, 'dns_not_pointed']);
  });

  test('our own name not resolving is not the customer\'s fault', async () => {
    zone.txt.set(`_platinum-verify.${name}`, [['pt-verify=tok']]);
    zone.a.set(name, ['203.0.113.7']);
    __setDomainsDnsResolverForTests(fakeDns);
    expect(await verifyDomainDns(name, 'tok', target)).toMatchObject({ ok: false, code: 'dns_timeout' });
  });

  test('the TXT value exactly, one record of any number, in chunks or whole', async () => {
    const cname = [target];
    expect(await check({ cname, txt: [['v=spf1 -all'], ['pt-ver', 'ify=tok']] })).toBe('ok');
    for (const v of [' pt-verify=tok', 'pt-verify=tok ', 'pt-verify=tok\n', 'pt-verify=tokx', 'PT-VERIFY=tok']) expect([v, await check({ cname, txt: [[v]] })]).toEqual([v, 'txt_missing']);
  });

  test('DNS that does not answer decides nothing: a retryable answer, not a missing record', async () => {
    const down = () => Promise.reject(Object.assign(new Error('queryTxt ETIMEOUT'), { code: 'ETIMEOUT' }));
    zone.txt.set(`_platinum-verify.${name}`, [['pt-verify=tok']]);
    zone.a.set(name, ['203.0.113.7']);
    try {
      for (const over of [
        { resolveTxt: down }, { resolveCname: down }, { resolve4: down }, { resolve6: down },
        { resolve4: (n: string) => n === target ? down() : fakeDns.resolve4(n) },
        { resolveTxt: () => new Promise<never>(() => {}) },
      ] as Partial<DomainsDnsResolver>[]) {
        __setDomainsDnsResolverForTests({ ...fakeDns, ...over });
        expect(await verifyDomainDns(name, 'tok', target)).toMatchObject({ ok: false, code: 'dns_timeout' });
      }
    } finally { __setDomainsDnsResolverForTests(fakeDns); }
  });
});

/** A DNS server on this machine, answering from `zone`; every answer, "no such record" too, may be cached for an hour. */
async function dnsServer(zone: Record<string, string>) {
  const TYPES: Record<number, string> = { 1: 'A', 5: 'CNAME', 16: 'TXT', 28: 'AAAA' };
  const num = (n: number, bytes: number) => { const b = Buffer.alloc(bytes); b.writeUIntBE(n, 0, bytes); return b; };
  const str = (s: string) => Buffer.concat([num(s.length, 1), Buffer.from(s)]);
  const name = (n: string) => Buffer.concat([...n.split('.').map(str), num(0, 1)]);
  const record = (type: number, data: Buffer) => Buffer.concat([num(0xc00c, 2), num(type, 2), num(1, 2), num(3600, 4), num(data.length, 2), data]);
  const socket = createSocket('udp4');
  socket.on('message', (q, from) => {
    const labels: string[] = [];
    let at = 12;
    while (q[at]) { labels.push(q.toString('latin1', at + 1, at + 1 + q[at]!)); at += q[at]! + 1; }
    const type = q.readUInt16BE(at + 1), value = zone[`${TYPES[type]} ${labels.join('.').toLowerCase()}`];
    const answer = value === undefined
      ? record(6, Buffer.concat([name('ns.shop.com'), name('admin.shop.com'), ...[1, 3600, 3600, 3600, 3600].map((n) => num(n, 4))]))
      : record(type, type === 1 ? Buffer.from(value.split('.').map(Number)) : type === 16 ? str(value) : name(value));
    const head = [q.subarray(0, 2), num(0x8180, 2), num(1, 2), num(value === undefined ? 0 : 1, 2), num(value === undefined ? 1 : 0, 2), num(0, 2)];
    socket.send(Buffer.concat([...head, q.subarray(12, at + 5), answer]), from.port, from.address);
  });
  await new Promise<void>((up) => socket.bind(0, '127.0.0.1', up));
  return { address: `127.0.0.1:${socket.address().port}`, close: () => socket.close() };
}

test('a corrected record counts at the next check, whatever the last answer\'s TTL', async () => {
  const name = 'www.shop.com', target = 'shop.apps.example.net';
  const records: Record<string, string> = { [`TXT _platinum-verify.${name}`]: 'pt-verify=tok', [`A ${name}`]: '198.51.100.9', [`A ${target}`]: '203.0.113.7' };
  const server = await dnsServer(records);
  __setDomainsDnsResolverForTests(null);
  __setDomainsDnsServersForTests([server.address]);
  try {
    expect(await verifyDomainDns(name, 'tok', target)).toMatchObject({ code: 'dns_not_pointed', details: { cname_found: [], addresses_found: ['198.51.100.9'] } });
    delete records[`A ${name}`];
    records[`CNAME ${name}`] = target;
    expect(await verifyDomainDns(name, 'tok', target)).toEqual({ ok: true });
    // And the other way: a proof taken away is gone.
    delete records[`TXT _platinum-verify.${name}`];
    expect(await verifyDomainDns(name, 'tok', target)).toMatchObject({ code: 'txt_missing' });
  } finally {
    __setDomainsDnsServersForTests(null);
    __setDomainsDnsResolverForTests(fakeDns);
    server.close();
  }
});

describe('custom domains', () => {
  dbTest('add, list, verify by TXT + CNAME, and delete', async () => {
    const app = await mkApp(rig.org);
    const name = host('www');
    const add = await rig.call('POST', `/${app.id}/domains`, { hostname: ` ${name.toUpperCase()}. ` });
    expect(add.status).toBe(201);
    expect(add.body).toMatchObject({ app_id: app.id, hostname: name, status: 'pending', verified_at: null });
    expect(add.body.id).toMatch(/^dom_/);
    expect(add.body.dns_instructions.txt).toMatchObject({ type: 'TXT', host: `_platinum-verify.${name}` });
    expect(add.body.dns_instructions.txt.value).toMatch(/^pt-verify=[A-Za-z0-9_-]{24}$/);
    expect(add.body.dns_instructions.cname).toEqual({ type: 'CNAME', host: name, target: `${app.slug}.apps.sbx.test` });
    expect(add.body.dns_instructions.is_apex).toBe(false);

    // Nothing in DNS yet, then the TXT without the pointer: both say what is missing.
    const none = await rig.call('POST', `/${app.id}/domains/${add.body.id}/verify`);
    expect([none.status, none.body.code]).toEqual([422, 'txt_missing']);
    expect(none.body.dns_instructions.txt.value).toBe(add.body.dns_instructions.txt.value);
    zone.txt.set(`_platinum-verify.${name}`, [[`${add.body.dns_instructions.txt.value} `]]);
    expect((await rig.call('POST', `/${app.id}/domains/${add.body.id}/verify`)).body.code).toBe('txt_missing');
    zone.txt.set(`_platinum-verify.${name}`, [[add.body.dns_instructions.txt.value]]);
    zone.cname.set(name, ['someone-else.example.net']);
    expect((await rig.call('POST', `/${app.id}/domains/${add.body.id}/verify`)).body.code).toBe('dns_not_pointed');
    // A near-miss token is not the token.
    zone.txt.set(`_platinum-verify.${name}`, [[`${add.body.dns_instructions.txt.value}x`]]);
    zone.cname.set(name, [`${app.slug}.apps.sbx.test.`]);
    expect((await rig.call('POST', `/${app.id}/domains/${add.body.id}/verify`)).body.code).toBe('txt_missing');
    expect(evicted).toEqual([]);

    publish(add.body);
    const ok = await rig.call('POST', `/${app.id}/domains/${add.body.id}/verify`);
    expect([ok.status, ok.body.status]).toEqual([200, 'verified']);
    expect(ok.body.verified_at).toBeTruthy();
    expect(evicted).toEqual([name]);
    // Verifying again looks again, and changes nothing else.
    const again = await rig.call('POST', `/${app.id}/domains/${add.body.id}/verify`);
    expect([again.status, again.body.status, again.body.verified_at, again.body.reason]).toEqual([200, 'verified', ok.body.verified_at, null]);

    const list = await rig.call('GET', `/${app.id}/domains`);
    expect(list.body.map((d: any) => [d.hostname, d.status])).toEqual([[name, 'verified']]);
    expect((await pg`SELECT action FROM audit_events WHERE org_id = ${rig.org} AND action LIKE 'app.domain.%' AND resource_id = ${app.id} ORDER BY created_at`).map((r) => r.action))
      .toEqual(['app.domain.create', 'app.domain.verify']);

    const del = await rig.call('DELETE', `/${app.id}/domains/${add.body.id}`);
    expect([del.status, del.body]).toEqual([200, { id: add.body.id, deleted: true }]);
    expect(evicted).toEqual([name, name]);
    expect((await rig.call('GET', `/${app.id}/domains`)).body).toEqual([]);
    expect((await rig.call('DELETE', `/${app.id}/domains/${add.body.id}`)).status).toBe(404);
  });

  dbTest('an address record points a name here too, an apex is told how', async () => {
    const app = await mkApp(rig.org);
    for (const by of ['a', 'aaaa'] as const) {
      const d = (await rig.call('POST', `/${app.id}/domains`, { hostname: host(by) })).body;
      publish(d, by);
      expect((await rig.call('POST', `/${app.id}/domains/${d.id}/verify`)).body.status).toBe('verified');
    }
    const apex = await rig.call('POST', `/${app.id}/domains`, { hostname: `apex${process.pid}${Date.now()}.com` });
    expect([apex.status, apex.body.dns_instructions.is_apex, typeof apex.body.dns_instructions.apex_note]).toEqual([201, true, 'string']);
    for (const [h, is] of [['shop.co.uk', true], ['www.shop.co.uk', false], ['shop.com.au', true], ['www.shop.com', false]] as const) {
      expect([h, dnsInstructionsFor(h, 't', 'x').is_apex]).toEqual([h, is]);
    }
  });

  dbTest('refuses a bad hostname, a duplicate and an eleventh domain', async () => {
    const app = await mkApp(rig.org);
    for (const hostname of ['https://x.example.com', 'api.platinum.dev', 'x.apps.sbx.test', undefined]) {
      const r = await rig.call('POST', `/${app.id}/domains`, { hostname });
      expect([hostname, r.status, r.body.code]).toEqual([hostname, 400, 'invalid_hostname']);
    }
    const names = Array.from({ length: MAX_CUSTOM_DOMAINS_PER_APP }, (_, i) => host(`cap${i}`));
    for (const hostname of names) expect((await rig.call('POST', `/${app.id}/domains`, { hostname })).status).toBe(201);
    const dup = await rig.call('POST', `/${app.id}/domains`, { hostname: names[0] });
    expect([dup.status, dup.body.code]).toEqual([409, 'domain_exists']);
    const over = await rig.call('POST', `/${app.id}/domains`, { hostname: host('over') });
    expect([over.status, over.body]).toMatchObject([429, { code: 'domain_limit_exceeded', max: 10 }]);
    // Ten adds at once to a fresh app cannot pass the cap together.
    const fresh = await mkApp(rig.org);
    const burst = await Promise.all(Array.from({ length: 14 }, (_, i) => rig.call('POST', `/${fresh.id}/domains`, { hostname: host(`burst${i}`) })));
    expect(burst.filter((r) => r.status === 201).length).toBe(MAX_CUSTOM_DOMAINS_PER_APP);
    expect(burst.filter((r) => r.status === 429).length).toBe(4);
  });

  dbTest('a pending claim cannot squat a name; the org that proves it gets it, once', async () => {
    const mine = await mkApp(rig.org), theirs = await mkApp(other), theirsToo = await mkApp(other);
    const name = host('contested');
    // Another org adds the name first and never proves it.
    const squat = await asOther('POST', `/${theirs.id}/domains`, { hostname: name });
    expect(squat.status).toBe(201);
    const claim = await rig.call('POST', `/${mine.id}/domains`, { hostname: name });
    expect(claim.status).toBe(201);
    // The squatter's token does not verify the owner's claim.
    zone.txt.set(`_platinum-verify.${name}`, [[squat.body.dns_instructions.txt.value]]);
    zone.cname.set(name, [claim.body.dns_instructions.cname.target]);
    expect((await rig.call('POST', `/${mine.id}/domains/${claim.body.id}/verify`)).body.code).toBe('txt_missing');
    publish(claim.body);
    expect((await rig.call('POST', `/${mine.id}/domains/${claim.body.id}/verify`)).body.status).toBe('verified');
    // Proving it voided the pending claim; nobody else can add or verify it now.
    expect((await pg`SELECT 1 FROM app_custom_domains WHERE id = ${squat.body.id}`).length).toBe(0);
    const late = await asOther('POST', `/${theirsToo.id}/domains`, { hostname: name });
    expect([late.status, late.body.code]).toEqual([409, 'domain_taken']);
    // Even a pending row that slipped in before the verify cannot reach verified (the unique index).
    await pg`INSERT INTO app_custom_domains (id, app_id, org_id, hostname, verification_token) VALUES (${`dom_${ulid()}`}, ${theirsToo.id}, ${other}, ${name}, 'tok')`;
    const [slipped] = await pg`SELECT id FROM app_custom_domains WHERE app_id = ${theirsToo.id} AND hostname = ${name}`;
    // DNS that is right for both: the one that has it keeps it.
    zone.txt.set(`_platinum-verify.${name}`, [['pt-verify=tok'], [claim.body.dns_instructions.txt.value]]);
    zone.cname.clear();
    for (const n of [name, `${mine.slug}.apps.sbx.test`, `${theirsToo.slug}.apps.sbx.test`]) zone.a.set(n, ['203.0.113.7']);
    const race = await asOther('POST', `/${theirsToo.id}/domains/${slipped!.id}/verify`);
    expect([race.status, race.body.code]).toEqual([409, 'domain_taken']);
    expect((await pg`SELECT status FROM app_custom_domains WHERE id = ${slipped!.id}`)[0]!.status).toBe('pending');
  });

  dbTest('an org sees and touches only its own apps\' domains', async () => {
    const mine = await mkApp(rig.org), theirs = await mkApp(other);
    const d = (await rig.call('POST', `/${mine.id}/domains`, { hostname: host('iso') })).body;
    expect((await asOther('GET', `/${mine.id}/domains`)).status).toBe(404);
    expect((await asOther('POST', `/${mine.id}/domains`, { hostname: host('iso2') })).status).toBe(404);
    expect((await asOther('POST', `/${mine.id}/domains/${d.id}/verify`)).status).toBe(404);
    expect((await asOther('DELETE', `/${mine.id}/domains/${d.id}`)).status).toBe(404);
    // Its own app id with someone else's domain id: still not found.
    expect((await asOther('POST', `/${theirs.id}/domains/${d.id}/verify`)).status).toBe(404);
    expect((await asOther('DELETE', `/${theirs.id}/domains/${d.id}`)).status).toBe(404);
    expect((await rig.call('GET', `/${mine.id}/domains`)).body.map((x: any) => x.id)).toEqual([d.id]);
  });

  dbTest('deleting the app lets its hostnames go', async () => {
    const app = await mkApp(rig.org), next = await mkApp(other);
    const name = host('released');
    const d = (await rig.call('POST', `/${app.id}/domains`, { hostname: name })).body;
    const pending = (await rig.call('POST', `/${app.id}/domains`, { hostname: host('pending') })).body;
    publish(d);
    expect((await rig.call('POST', `/${app.id}/domains/${d.id}/verify`)).body.status).toBe('verified');
    evicted.length = 0;
    expect((await rig.call('DELETE', `/${app.id}`)).status).toBe(200);
    expect((await pg`SELECT id FROM app_custom_domains WHERE app_id = ${app.id}`).length).toBe(0);
    expect(evicted.sort()).toEqual([name, pending.hostname].sort());
    // Free for anyone who proves it now.
    const again = await asOther('POST', `/${next.id}/domains`, { hostname: name });
    expect(again.status).toBe(201);
    publish(again.body);
    expect((await asOther('POST', `/${next.id}/domains/${again.body.id}/verify`)).body.status).toBe('verified');
  });

  dbTest('an app and its hostnames are deleted together or not at all', async () => {
    const app = await mkApp(rig.org);
    const d = (await rig.call('POST', `/${app.id}/domains`, { hostname: host('atomic') })).body;
    await pg.unsafe(`CREATE FUNCTION test_refuse_domain_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF OLD.app_id = '${app.id}' THEN RAISE EXCEPTION 'refused by test'; END IF; RETURN OLD; END $$;
      CREATE TRIGGER test_refuse_domain_delete BEFORE DELETE ON app_custom_domains FOR EACH ROW EXECUTE FUNCTION test_refuse_domain_delete()`);
    try {
      expect((await rig.call('DELETE', `/${app.id}`)).status).toBe(500);
    } finally { await pg.unsafe('DROP FUNCTION test_refuse_domain_delete() CASCADE'); }
    expect((await rig.app(app.id)).deleted_at).toBeNull();
    expect((await rig.call('GET', `/${app.id}/domains`)).body.map((x: any) => x.id)).toEqual([d.id]);
    expect(evicted).toEqual([]);
    expect((await rig.call('DELETE', `/${app.id}`)).status).toBe(200);
    expect(evicted).toEqual([d.hostname]);
  });

  dbTest('one verify wins when several run at once: one verified_at, one audit event', async () => {
    const app = await mkApp(rig.org);
    const d = (await rig.call('POST', `/${app.id}/domains`, { hostname: host('twice') })).body;
    publish(d);
    together = { of: 6, waiting: [] };
    const all = await Promise.all(Array.from({ length: 6 }, () => rig.call('POST', `/${app.id}/domains/${d.id}/verify`)));
    expect(all.map((r) => [r.status, r.body.status])).toEqual(all.map(() => [200, 'verified']));
    expect(new Set(all.map((r) => r.body.verified_at)).size).toBe(1);
    expect((await pg`SELECT 1 FROM audit_events WHERE resource_id = ${app.id} AND action = 'app.domain.verify'`).length).toBe(1);
    expect(evicted).toEqual([d.hostname]);
  });

  dbTest('two orgs proving one name at once: one gets it, the other is refused, nothing deadlocks', async () => {
    const mine = await mkApp(rig.org), theirs = await mkApp(other);
    for (let i = 0; i < 8; i++) {
      const name = host(`duel${i}`);
      const a = (await rig.call('POST', `/${mine.id}/domains`, { hostname: name })).body, b = (await asOther('POST', `/${theirs.id}/domains`, { hostname: name })).body;
      zone.txt.set(`_platinum-verify.${name}`, [[a.dns_instructions.txt.value], [b.dns_instructions.txt.value]]);
      for (const n of [name, a.dns_instructions.cname.target, b.dns_instructions.cname.target]) zone.a.set(n, ['203.0.113.7']);
      together = { of: 2, waiting: [] };
      const r = await Promise.all([rig.call('POST', `/${mine.id}/domains/${a.id}/verify`), asOther('POST', `/${theirs.id}/domains/${b.id}/verify`)]);
      const [won, lost] = r.map((x) => x.status).sort();
      expect([won, [404, 409].includes(lost!)]).toEqual([200, true]);
      expect((await pg`SELECT status FROM app_custom_domains WHERE hostname = ${name}`).map((x) => x.status)).toEqual(['verified']);
      await pg`DELETE FROM app_custom_domains WHERE hostname = ${name}`;
    }
  });

  dbTest('an add racing another org\'s verify leaves no pending claim behind, in either order', async () => {
    const mine = await mkApp(rig.org), theirs = await mkApp(other);
    for (const first of ['verify', 'add'] as const) {
      const name = host(`race-${first}`);
      const d = (await rig.call('POST', `/${mine.id}/domains`, { hostname: name })).body;
      publish(d);
      const verify = () => rig.call('POST', `/${mine.id}/domains/${d.id}/verify`), add = () => asOther('POST', `/${theirs.id}/domains`, { hostname: name });
      // Holding the name's own lock queues both behind it, in the order they came.
      const queued = async (n: number) => rig.until(`${n} waiting for the name`, async () => (await pg`
        SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
           AND objid = (hashtext(${`app-domain:${name}`})::bigint & 4294967295)`).length === n);
      const [v, p] = await pg.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(hashtext(${`app-domain:${name}`}))`;
        const one = first === 'verify' ? verify() : add();
        await queued(1);
        const two = first === 'verify' ? add() : verify();
        await queued(2);
        return [first === 'verify' ? one : two, first === 'verify' ? two : one].map((x) => ({ x }));
      });
      expect((await v!.x).body.status).toBe('verified');
      expect((await p!.x).status).toBe(first === 'verify' ? 409 : 201);
      expect((await pg`SELECT app_id, status FROM app_custom_domains WHERE hostname = ${name}`).map((x) => [x.app_id, x.status])).toEqual([[mine.id, 'verified']]);
    }
  });
});

describe('a verified domain is looked at again', () => {
  const HOUR = 3600_000;
  const row = async (id: string) => (await pg`SELECT * FROM app_custom_domains WHERE id = ${id}`)[0]!;
  const verify = (app: { id: string }, d: any, as: (m: string, p: string, b?: unknown) => Promise<{ status: number; body: any }> = (m, p, b) => rig.call(m, p, b)) => as('POST', `/${app.id}/domains/${d.id}/verify`);
  /** A verified domain of a new app, with its DNS in the zone. */
  async function verified(tag: string) {
    const app = await mkApp(rig.org);
    const d = (await rig.call('POST', `/${app.id}/domains`, { hostname: host(tag) })).body;
    publish(d);
    expect((await verify(app, d)).body.status).toBe('verified');
    evicted.length = 0;
    return { app, d };
  }
  const forget = (d: any) => { zone.txt.delete(d.dns_instructions.txt.host); zone.cname.set(d.hostname, ['parked.example.net']); };
  const down = () => Promise.reject(Object.assign(new Error('queryTxt ETIMEOUT'), { code: 'ETIMEOUT' }));

  dbTest('verify looks at DNS a year later too, and says what is wrong', async () => {
    const { app, d } = await verified('aged');
    await pg`UPDATE app_custom_domains SET verified_at = now() - interval '365 days', created_at = now() - interval '365 days' WHERE id = ${d.id}`;
    forget(d);
    const r = await verify(app, d);
    expect([r.status, r.body.code, r.body.status]).toEqual([422, 'txt_missing', 'verified']);
    expect(r.body.failing_since).toBeTruthy();
    const [seen] = (await rig.call('GET', `/${app.id}/domains`)).body;
    expect(seen).toMatchObject({ status: 'verified', reason: { code: 'txt_missing' }, failing_since: r.body.failing_since });
    publish(d);
    expect((await verify(app, d)).body).toMatchObject({ status: 'verified', reason: null, failing_since: null });
  });

  dbTest('wrong for days: suspended, with the reason; DNS that does not answer counts for nothing', async () => {
    const { recheckDomains } = await import('./domainChecks');
    const { app, d } = await verified('lapsed');
    const t0 = Date.now(), pass = (h: number) => recheckDomains(new Date(t0 + h * HOUR));
    const at = async () => { const r = await row(d.id); return [r.status, r.failures, r.failing_since !== null]; };
    // Not due yet, then due and right.
    forget(d);
    await pass(5);
    expect(await at()).toEqual(['verified', 0, false]);
    publish(d);
    await pass(7);
    expect(await at()).toEqual(['verified', 0, false]);
    // Wrong, then right again: the slate is clean.
    forget(d);
    await pass(14);
    expect(await at()).toEqual(['verified', 1, true]);
    publish(d);
    await pass(16);
    expect(await at()).toEqual(['verified', 0, false]);
    // A resolver outage of four days.
    __setDomainsDnsResolverForTests({ ...fakeDns, resolveTxt: down });
    for (let h = 23; h < 23 + 96; h += 2) await pass(h);
    expect(await at()).toEqual(['verified', 0, false]);
    __setDomainsDnsResolverForTests(fakeDns);
    // Wrong from hour 200: it serves for the whole of the grace, checked hourly.
    forget(d);
    for (let h = 200; h < 200 + 71; h += 2) await pass(h);
    expect((await at()).slice(0, 1)).toEqual(['verified']);
    expect(evicted).not.toContain(d.hostname);
    await pass(273);
    expect(await at()).toEqual(['suspended', 37, true]);
    expect(evicted.filter((h) => h === d.hostname).length).toBe(1);
    const [view] = (await rig.call('GET', `/${app.id}/domains`)).body;
    expect(view).toMatchObject({ status: 'suspended', reason: { code: 'txt_missing' } });
    expect(view.reason.message).toContain(`_platinum-verify.${d.hostname}`);
    expect((await pg`SELECT actor_type, metadata FROM audit_events WHERE resource_id = ${app.id} AND action = 'app.domain.suspend'`).map((e) => [e.actor_type, (e.metadata as any).hostname]))
      .toEqual([['system', d.hostname]]);
    // Left alone from here; its owner verifies it again.
    await pass(400);
    expect(await at()).toEqual(['suspended', 37, true]);
    expect((await verify(app, d)).status).toBe(422);
    publish(d);
    expect((await verify(app, d)).body).toMatchObject({ status: 'verified', reason: null, failing_since: null });
  });

  dbTest('few checks are not enough, however long apart', async () => {
    const { recheckDomains } = await import('./domainChecks');
    const { d } = await verified('sparse');
    forget(d);
    for (let i = 1; i <= 5; i++) { await recheckDomains(new Date(Date.now() + i * 100 * HOUR)); expect((await row(d.id)).status).toBe('verified'); }
    await recheckDomains(new Date(Date.now() + 600 * HOUR));
    expect((await row(d.id)).status).toBe('suspended');
  });

  dbTest('a pass is a bounded batch, each domain is one control plane\'s, and an older answer never replaces a newer', async () => {
    const { RECHECK, recheckDomains, recordCheck } = await import('./domainChecks');
    const app = await mkApp(rig.org);
    const names = Array.from({ length: 7 }, (_, i) => host(`batch${i}`));
    for (const n of names) {
      await pg`INSERT INTO app_custom_domains (id, app_id, org_id, hostname, verification_token, status, next_check_at)
               VALUES (${`dom_${ulid()}`}, ${app.id}, ${rig.org}, ${n}, 'tok', 'verified', now() - interval '1 year')`;
      zone.txt.set(`_platinum-verify.${n}`, [['pt-verify=tok']]);
      zone.cname.set(n, [`${app.slug}.apps.sbx.test`]);
    }
    const asked: string[] = [];
    __setDomainsDnsResolverForTests({ ...fakeDns, resolveTxt: (n) => { asked.push(n); return fakeDns.resolveTxt(n); } });
    const was = RECHECK.batch;
    RECHECK.batch = 3;
    try {
      expect(await recheckDomains()).toBe(3);
      expect((await Promise.all([recheckDomains(), recheckDomains()])).reduce((a, b) => a + b, 0)).toBe(4);
      expect(await recheckDomains()).toBe(0);
    } finally { RECHECK.batch = was; __setDomainsDnsResolverForTests(fakeDns); }
    expect(asked.sort()).toEqual(names.map((n) => `_platinum-verify.${n}`).sort());

    const { appCustomDomains } = await import('./schema');
    const { db } = await import('../db/client');
    const { eq } = await import('drizzle-orm');
    const read = async () => (await db.select().from(appCustomDomains).where(eq(appCustomDomains.hostname, names[0]!)))[0]!;
    const before = await read();
    await recordCheck(before, { ok: true }, new Date(Date.now() + HOUR));
    await recordCheck(before, { ok: false, code: 'txt_missing', error: 'late', details: { txt_found: [], cname_found: [], addresses_found: [] } }, new Date());
    expect(await read()).toMatchObject({ failures: 0, failingSince: null, checkCode: null });
  });

  dbTest('whoever has the name now can add and prove it at once; the app that lost it is told', async () => {
    const { app, d } = await verified('sold');
    const next = await mkApp(other);
    const add = () => asOther('POST', `/${next.id}/domains`, { hostname: d.hostname });
    // While its DNS is right, or silent, it is not to be had.
    expect((await add()).body.code).toBe('domain_taken');
    __setDomainsDnsResolverForTests({ ...fakeDns, resolveTxt: down });
    const silent = await add();
    expect([silent.status, silent.body.code]).toEqual([503, 'dns_timeout']);
    __setDomainsDnsResolverForTests(fakeDns);
    // Sold: the old records are gone. Adding it takes nothing away yet.
    forget(d);
    const claim = await add();
    expect([claim.status, claim.body.status]).toEqual([201, 'pending']);
    expect((await row(d.id)).status).toBe('verified');
    expect((await verify(next, claim.body, asOther)).status).toBe(422);
    evicted.length = 0;
    publish(claim.body);
    expect((await verify(next, claim.body, asOther)).body.status).toBe('verified');
    expect(new Set(evicted)).toEqual(new Set([d.hostname]));
    expect((await rig.call('GET', `/${app.id}/domains`)).body[0]).toMatchObject({ status: 'suspended', reason: { code: 'claimed' } });
    // The old holder cannot take it back without the DNS, and can with it.
    expect((await verify(app, d)).status).toBe(422);
    expect((await row(claim.body.id)).status).toBe('verified');
    publish(d);
    expect((await verify(app, d)).body.status).toBe('verified');
    expect((await row(claim.body.id)).status).toBe('suspended');
    expect((await pg`SELECT count(*)::int AS n FROM app_custom_domains WHERE hostname = ${d.hostname} AND status IN ('verified', 'active')`)[0]!.n).toBe(1);
  });

  dbTest('a suspended name is anybody\'s to prove', async () => {
    const { app, d } = await verified('free');
    const next = await mkApp(other);
    await pg`UPDATE app_custom_domains SET status = 'suspended', next_check_at = NULL, check_code = 'txt_missing' WHERE id = ${d.id}`;
    const claim = await asOther('POST', `/${next.id}/domains`, { hostname: d.hostname });
    expect(claim.status).toBe(201);
    publish(claim.body);
    expect((await verify(next, claim.body, asOther)).body.status).toBe('verified');
    expect((await row(d.id)).status).toBe('suspended');
    expect((await rig.call('DELETE', `/${app.id}/domains/${d.id}`)).status).toBe(200);
    expect((await row(claim.body.id)).status).toBe('verified');
  });

  /** As after days of wrong answers: one more suspends it. */
  const aboutToLapse = (id: string) => pg`UPDATE app_custom_domains SET failures = 5, failing_since = now() - interval '73 hours', check_code = 'txt_missing', checked_at = now() - interval '1 hour' WHERE id = ${id}`;

  dbTest('a right answer ends the streak whoever caused the look, also with another check in between', async () => {
    const { recordCheck, recheckDomains } = await import('./domainChecks');
    const { app, d } = await verified('streak');
    const next = await mkApp(other);
    await aboutToLapse(d.id);
    // Another org tries to add the name: the holder's DNS is right.
    expect((await asOther('POST', `/${next.id}/domains`, { hostname: d.hostname })).status).toBe(409);
    expect(await row(d.id)).toMatchObject({ failures: 0, failing_since: null, check_code: null });
    // And tries to verify a claim it had, with DNS that is right for both.
    await aboutToLapse(d.id);
    const claim = `dom_${ulid()}`;
    await pg`INSERT INTO app_custom_domains (id, app_id, org_id, hostname, verification_token) VALUES (${claim}, ${next.id}, ${other}, ${d.hostname}, 'tok')`;
    zone.txt.set(`_platinum-verify.${d.hostname}`, [['pt-verify=tok'], [d.dns_instructions.txt.value]]);
    zone.cname.clear();
    for (const n of [d.hostname, `${app.slug}.apps.sbx.test`, `${next.slug}.apps.sbx.test`]) zone.a.set(n, ['203.0.113.7']);
    expect((await asOther('POST', `/${next.id}/domains/${claim}/verify`)).status).toBe(409);
    expect(await row(d.id)).toMatchObject({ status: 'verified', failures: 0, failing_since: null });
    // A look that was reading while another wrote: right still wins, and the answer is the row as it is now.
    const { appCustomDomains } = await import('./schema');
    const { db } = await import('../db/client');
    const { eq } = await import('drizzle-orm');
    const [before] = await db.select().from(appCustomDomains).where(eq(appCustomDomains.id, d.id));
    await aboutToLapse(d.id);
    expect(await recordCheck(before!, { ok: true })).toMatchObject({ failures: 0, failingSince: null });
    await aboutToLapse(d.id);
    const wrong: DnsVerdict = { ok: false, code: 'txt_missing', error: 'x', details: { txt_found: [], cname_found: [], addresses_found: [] } };
    expect(await recordCheck(before!, wrong)).toMatchObject({ status: 'verified', failures: 5 });
    // DNS that does not answer, past the grace: nothing is decided, and nobody is told it was.
    evicted.length = 0;
    await pg`UPDATE app_custom_domains SET next_check_at = now() WHERE id = ${d.id}`;
    __setDomainsDnsResolverForTests({ ...fakeDns, resolveTxt: down });
    await recheckDomains();
    __setDomainsDnsResolverForTests(fakeDns);
    expect(await row(d.id)).toMatchObject({ status: 'verified', failures: 5 });
    expect(evicted).toEqual([]);
    expect((await pg`SELECT 1 FROM audit_events WHERE resource_id = ${app.id} AND action = 'app.domain.suspend'`).length).toBe(0);
  });

  dbTest('ownership is looked at with Apps off too', async () => {
    const { K, setConfig } = await import('../config');
    const { startAppsWorker } = await import('./worker');
    const { d } = await verified('off');
    forget(d);
    await pg`UPDATE app_custom_domains SET next_check_at = now() WHERE id = ${d.id}`;
    let leader = true;
    await setConfig(K.APPS_ENABLED, false, 'apps-rig');
    try {
      startAppsWorker(() => leader, 20);
      await rig.until('the check', async () => (await row(d.id)).failures === 1);
    } finally { leader = false; await setConfig(K.APPS_ENABLED, true, 'apps-rig'); }
  });

  dbTest('a region\'s API origin is ours, from the moment it is configured', async () => {
    const { K, cfgJson, setConfig, resetConfig } = await import('../config');
    const { DEFAULT_REGIONS } = await import('../regionsDefault');
    const app = await mkApp(rig.org);
    const name = host('api-region');
    const d = (await rig.call('POST', `/${app.id}/domains`, { hostname: name })).body;
    publish(d);
    const map = { ...DEFAULT_REGIONS, ...(cfgJson<Record<string, any>>(K.REGIONS) ?? {}) };
    await setConfig(K.REGIONS, { ...map, 'eu-west': { ...map['eu-west'], api_origin: `https://${name}:8443/` } }, 'apps-rig');
    try {
      expect(normalizeCustomDomain(name).ok).toBe(false);
      const v = await verify(app, d);
      expect([v.status, v.body.code]).toEqual([400, 'invalid_hostname']);
      for (const hostname of [name, `www.${name}`]) expect((await rig.call('POST', `/${app.id}/domains`, { hostname })).body.code).toBe('invalid_hostname');
    } finally { await resetConfig(K.REGIONS, 'apps-rig'); }
    expect((await verify(app, d)).body.status).toBe('verified');
  });
});

// A control plane in another region: its own database is a copy that has not
// caught up. Here that is a role that finds an empty app_custom_domains first.
dbTest('every answer about domains comes from where they are written, not from a region\'s copy', async () => {
  const role = `pt_lag_${process.pid}`, app = await mkApp(rig.org), hostname = host('lag');
  await pg.unsafe(`CREATE SCHEMA ${role}; CREATE TABLE ${role}.app_custom_domains (LIKE public.app_custom_domains INCLUDING ALL);
    CREATE ROLE ${role} LOGIN PASSWORD 'lag'; GRANT USAGE ON SCHEMA public, ${role} TO ${role};
    GRANT ALL ON ALL TABLES IN SCHEMA public, ${role} TO ${role}; GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO ${role};
    ALTER ROLE ${role} SET search_path = ${role}, public`);
  try {
    const regional = new URL(url);
    regional.username = role;
    regional.password = 'lag';
    const child = Bun.spawn([process.execPath, '--no-env-file', '-e', `
      const { Hono } = await import('hono');
      await (await import('./src/config.ts')).loadConfig();
      const { GLOBAL_DB_IS_SEPARATE } = await import('./src/db/global.ts');
      const { sql } = await import('./src/db/client.ts');
      const api = new Hono();
      api.use('*', async (c, next) => { c.set('auth', { orgId: '${rig.org}', role: 'org', apiKeyId: null, userId: undefined }); await next(); });
      api.route('/', (await import('./src/api/apps.ts')).appsRoute);
      const call = async (method, path, body) => { const r = await api.request('/${app.id}/domains' + path, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) }); return { status: r.status, body: await r.json() }; };
      const list = async () => (await call('GET', '')).body.map((d) => d.hostname);
      const add = await call('POST', '', { hostname: '${hostname}' });
      const out = { separate: GLOBAL_DB_IS_SEPARATE, copy: (await sql\`SELECT 1 FROM app_custom_domains\`).length, add: add.status, listed: await list(),
        again: (await call('POST', '', { hostname: '${hostname}' })).body.code, verify: (await call('POST', '/' + add.body.id + '/verify')).status,
        del: (await call('DELETE', '/' + add.body.id)).status, after: await list(),
        held: (await call('POST', '', { hostname: '${hostname}' })).status, gone: (await api.request('/${app.id}', { method: 'DELETE' })).status };
      console.log('OUT ' + JSON.stringify(out));
      process.exit(0);`], {
      cwd: `${import.meta.dir}/../..`, stdout: 'pipe', stderr: 'inherit',
      env: { ...process.env, DATABASE_URL: regional.toString(), PT_DATABASE_URL_GLOBAL: url, NODE_ENV: 'test' },
    });
    const text = await new Response(child.stdout).text();
    // The name is real DNS's to answer in the child: no such record, or no answer.
    const { verify, ...out } = JSON.parse(/^OUT (.*)$/m.exec(text)?.[1] ?? '{}');
    expect(out).toEqual({ separate: true, copy: 0, add: 201, listed: [hostname], again: 'domain_exists', del: 200, after: [], held: 201, gone: 200 });
    // Deleted from there, the app lets go of the name everywhere.
    expect(await pg`SELECT 1 FROM app_custom_domains WHERE app_id = ${app.id}`).toHaveLength(0);
    expect([422, 503]).toContain(verify);
  } finally {
    await pg`DELETE FROM audit_outbox WHERE payload->>'orgId' = ${rig.org}`;
    await pg.unsafe(`DROP OWNED BY ${role} CASCADE; DROP SCHEMA ${role} CASCADE; DROP ROLE ${role}`);
  }
});
