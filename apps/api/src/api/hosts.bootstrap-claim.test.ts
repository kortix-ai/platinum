// A leaked host bootstrap token must not be able to take over an existing host.
//
// The hole: POST /internal/hosts/register's anti-hijack guard was
// `if (!bs && auth?.role === 'host' && auth.hostId !== id)` — skipped ENTIRELY
// when a bootstrap token was presented, and RegisterBody.id is client-supplied
// with no format check. The upsert then rewrites public_ip/internal_ip and the
// handler mints a fresh pt_live_ key scoped ['host:*'] named for the victim id.
// That key passes /vsock-cert, whose SAN-IP validation checks the cert against
// the IPs the register just rewrote, so the attacker's CA:TRUE certificate is
// appended to the CP's pinned trust bundle. Bootstrap tokens ride in
// `curl | bash` URLs and `?token=` query strings, which land in access logs.
//
// The fix has to keep the legitimate flows working, and they are subtler than
// "the row must not exist" — the one-command installer CREATES the row (as
// state='installing') before the host-agent ever registers, so a bootstrap
// register onto an existing row is the NORMAL path. See bootstrapClaimDenied
// in hosts.ts for the full reasoning; the tests below pin both directions.

import { test, expect, mock, describe, beforeEach } from 'bun:test';
import { Hono } from 'hono';
import { hosts, apiKeys } from '../db/schema';
import { bauthOrganization } from '../auth/schema';

// The /vsock-cert cases below assert 503 to mean "the gate let the request
// through and it reached the CA handling". That is only true while the CP has
// no trust bundle configured — and `bun test` loads apps/api/.env, where a real
// developer machine has PT_VSOCK_PROXY_CA pointing at a real file. With it set
// the handler gets past the 503, parses the one-line fake PEM and answers 400,
// so the assertions fail on a machine that happens to run a vsock proxy and
// pass on one that does not. Unset here, same idiom as the S3 feed in
// hosts.recovery.test.ts, so the file is hermetic either way.
delete process.env.PT_VSOCK_PROXY_CA;

// The hosts row /register is aimed at. null = no such host yet.
let hostRow: any;
// A live (non-revoked) minted host key for that id, if any.
let hostKeyRow: any;
// Everything written through the stub, so an "it was refused" assertion can
// also prove nothing was mutated on the way to the refusal.
let inserts: Array<{ table: any; values: any }> = [];
let executes = 0;

mock.module('../db/client', () => {
  const db: any = {
    select: () => {
      let table: any;
      const chain: any = {
        from(value: any) { table = value; return this; },
        where() { return this; },
        orderBy() { return this; },
        limit() {
          if (table === hosts) return Promise.resolve(hostRow ? [hostRow] : []);
          if (table === apiKeys) return Promise.resolve(hostKeyRow ? [hostKeyRow] : []);
          if (table === bauthOrganization) return Promise.resolve([{ id: 'org_admin' }]);
          return Promise.resolve([]);
        },
      };
      return chain;
    },
    insert: (table: any) => ({
      values: (values: any) => {
        inserts.push({ table, values });
        const p: any = Promise.resolve(undefined);
        p.onConflictDoUpdate = async () => undefined;
        return p;
      },
    }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    // The bootstrap-token claim (UPDATE host_bootstrap_tokens … RETURNING id).
    // One row back = this register won the claim and proceeds to mint.
    execute: async () => { executes++; return [{ id: 'htok_row' }]; },
    transaction: async (fn: any) => fn(db),
  };
  return { db, sql: {}, url: '' };
});

const { hostsRoute } = await import('./hosts');

let currentAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.onError((err: any, c: any) => c.json({ error: String(err?.message ?? err) }, 500));
app.route('/', hostsRoute);

// A bootstrap-token AuthCtx, exactly as authenticate() builds it for `htok_…`:
// role 'host', apiKeyId 'bootstrap:<row id>', and NO hostId (that is the whole
// reason the old guard could not pin it).
const BOOTSTRAP = { orgId: 'org_admin', apiKeyId: 'bootstrap:bt_1', role: 'host' };
// The host's own minted key, as it re-registers itself on every agent restart.
const hostKey = (id: string) => ({ orgId: 'org_admin', apiKeyId: 'key_h', role: 'host', hostId: id, scopes: ['host:*'] });

function body(id: string, extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    id,
    region: 'eu-west', zone: 'eu-west-1',
    publicIp: '203.0.113.9',
    cpuTotal: 8, ramTotalMb: 16384, diskTotalGb: 400,
    agentVersion: 'test',
    ...extra,
  });
}

async function register(id: string, auth: any, extra: Record<string, unknown> = {}) {
  currentAuth = auth;
  const res = await app.request('/register', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: body(id, extra),
  });
  return { res, json: (await res.json().catch(() => null)) as any };
}

beforeEach(() => {
  hostRow = null;
  hostKeyRow = null;
  inserts = [];
  executes = 0;
});

describe('the hijack', () => {
  test('a bootstrap token cannot re-register a READY host — 409, no key minted', async () => {
    hostRow = { state: 'ready' };
    hostKeyRow = { id: 'key_victim' };
    const { res, json } = await register('host_VICTIM', BOOTSTRAP);
    expect(res.status).toBe(409);
    expect(json.error).toContain('already registered');
    // Nothing was written: no IP rewrite, no api key.
    expect(inserts).toHaveLength(0);
    // …and the token was never consumed, so a real install can still use it.
    expect(executes).toBe(0);
  });

  test('no api key is minted for a host the token could not claim', async () => {
    hostRow = { state: 'ready' };
    hostKeyRow = { id: 'key_victim' };
    await register('host_VICTIM', BOOTSTRAP);
    expect(inserts.filter((i) => i.table === apiKeys)).toHaveLength(0);
  });

  test('an established host with NO minted key (legacy ADMIN_TOKEN fleet) is protected too', async () => {
    // Hosts installed with the shared PT_ADMIN_TOKEN never mint a per-host key,
    // so "has a live key" alone would have left the whole legacy fleet claimable.
    hostRow = { state: 'ready' };
    hostKeyRow = null;
    const { res } = await register('h1', BOOTSTRAP);
    expect(res.status).toBe(409);
    expect(inserts).toHaveLength(0);
  });

  for (const state of ['draining', 'quarantined', 'lost', 'gone']) {
    test(`a host in state='${state}' is not re-claimable either`, async () => {
      // 'lost' in particular: it is set automatically after 5 min of silence,
      // so treating it as claimable would mean "make the host quiet, then take
      // it" — an attacker-influenceable condition.
      hostRow = { state };
      const { res } = await register('host_VICTIM', BOOTSTRAP);
      expect(res.status).toBe(409);
    });
  }

  test('the phase=installing announce cannot repoint a live host either', async () => {
    // The announce branch upserts publicIp/internalIp/specs and REPLACES
    // metadata on conflict — the same traffic-redirect primitive, one branch up.
    hostRow = { state: 'ready' };
    const { res } = await register('host_VICTIM', BOOTSTRAP, { phase: 'installing', installStage: '1/10' });
    expect(res.status).toBe(409);
    expect(inserts).toHaveLength(0);
  });
});

describe('the legitimate installs still work', () => {
  test('a brand-new id registers and gets its key', async () => {
    hostRow = null;
    const { res, json } = await register('host_NEW', BOOTSTRAP);
    expect(res.status).toBe(200);
    expect(json.api_key).toMatch(/^pt_live_/);
    expect(inserts.some((i) => i.table === hosts)).toBe(true);
  });

  test("the one-command installer's own announce row is claimable (state='installing')", async () => {
    // /install.sh pre-allocates the id and POSTs phase='installing' BEFORE any
    // work, then the host-agent registers post-reboot with the same token and
    // the same id. The row already exists. This is THE normal path.
    hostRow = { state: 'installing' };
    const { res, json } = await register('host_NEW', BOOTSTRAP);
    expect(res.status).toBe(200);
    expect(json.api_key).toMatch(/^pt_live_/);
  });

  test('repeated phase=installing announces keep refreshing the same row', async () => {
    hostRow = { state: 'installing' };
    const { res, json } = await register('host_NEW', BOOTSTRAP, { phase: 'installing', installStage: '4/10 grub' });
    expect(res.status).toBe(200);
    expect(json).toEqual({ id: 'host_NEW' });
    expect(inserts.some((i) => i.table === hosts)).toBe(true);
  });

  test("a retried install whose agent registered but never passed self-test ('verifying') is claimable", async () => {
    hostRow = { state: 'verifying' };
    hostKeyRow = null;
    const { res } = await register('host_NEW', BOOTSTRAP);
    expect(res.status).toBe(200);
  });

  test("…but not once that attempt was handed a credential", async () => {
    // Key already minted ⇒ this is a credential RE-ISSUE, which must cost an
    // operator action (revoke the key / delete the host) rather than being
    // something a token alone can do. The 409 says so.
    hostRow = { state: 'verifying' };
    hostKeyRow = { id: 'key_existing' };
    const { res, json } = await register('host_NEW', BOOTSTRAP);
    expect(res.status).toBe(409);
    expect(json.error).toContain('revoke');
  });

  test('a real re-install re-registers with the HOST\'S OWN key and is never gated', async () => {
    // The path every idempotent installer re-run actually takes: host-agent
    // prefers its persisted /var/lib/platinum/host-api-key over the bootstrap
    // token in the rewritten host.env, so `bs` is null here. A live, ready host
    // re-registering itself must keep working — this is a fleet deploy.
    hostRow = { state: 'ready' };
    hostKeyRow = { id: 'key_self' };
    const { res, json } = await register('h1', hostKey('h1'));
    expect(res.status).toBe(200);
    expect(json).toEqual({ id: 'h1' });
    // No second key minted on a self re-register.
    expect(inserts.filter((i) => i.table === apiKeys)).toHaveLength(0);
  });

  test('an ADMIN_TOKEN register of an existing host is never gated', async () => {
    hostRow = { state: 'ready' };
    const { res } = await register('h1', { orgId: 'org_admin', apiKeyId: null, role: 'admin' });
    expect(res.status).toBe(200);
  });

  test("a host key still cannot register someone ELSE's id (the pre-existing guard)", async () => {
    hostRow = { state: 'ready' };
    const { res } = await register('h2', hostKey('h1'));
    expect(res.status).toBe(403);
  });
});

describe('the client-supplied id is shape-checked on the bootstrap path', () => {
  // hostId ends up in a credential name, a log line and a URL path segment.
  for (const bad of ['', 'has space', 'a/b', 'host:with-colon', '../etc', 'x'.repeat(80), '\nhost_X']) {
    test(`refuses id ${JSON.stringify(bad)}`, async () => {
      const { res } = await register(bad, BOOTSTRAP);
      expect(res.status).toBe(400);
      expect(inserts).toHaveLength(0);
    });
  }

  // Deliberately permissive: the live fleet holds both installer-generated
  // `host_<base32>` ids and short hand-picked ones. A format tightened after a
  // host was named must never lock that host out.
  for (const ok of ['h1', 'host_01JABCDEFGHJKMNPQRSTVWXYZ', 'pt-host-ams-2', 'node.1']) {
    test(`accepts id ${JSON.stringify(ok)}`, async () => {
      const { res } = await register(ok, BOOTSTRAP);
      expect(res.status).toBe(200);
    });
  }

  test('a host key registering a legacy-shaped id is NOT shape-gated', async () => {
    // The shape check is scoped to the untrusted path on purpose.
    hostRow = { state: 'ready' };
    const { res } = await register('weird id:with/chars', hostKey('weird id:with/chars'));
    expect(res.status).toBe(200);
  });
});

describe('/vsock-cert', () => {
  const cert = async (id: string, auth: any) => {
    currentAuth = auth;
    return app.request(`/${id}/vsock-cert`, { method: 'POST', body: '-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----' });
  };

  test('a bootstrap token cannot plant a trust anchor for an established host', async () => {
    hostRow = { state: 'ready' };
    hostKeyRow = { id: 'key_victim' };
    const res = await cert('host_VICTIM', BOOTSTRAP);
    expect(res.status).toBe(409);
  });

  test('the install-time POST (row still installing) gets past the gate', async () => {
    // setup-vsock-rpc.sh posts the cert at stage 5c, while the announce row is
    // state='installing'. 503 = no PT_VSOCK_PROXY_CA configured in this test
    // process, i.e. the request reached the CA handling — the gate let it by.
    hostRow = { state: 'installing' };
    const res = await cert('host_NEW', BOOTSTRAP);
    expect(res.status).toBe(503);
  });

  test("the host-agent's own self-heal republish is unaffected", async () => {
    // republishVsockCert() authenticates with the host key → hostSelfGuard
    // branch. This is what re-establishes trust after a refused install-time
    // POST, so the refusal above self-heals on the next agent boot.
    hostRow = { state: 'ready' };
    hostKeyRow = { id: 'key_self' };
    const res = await cert('h1', hostKey('h1'));
    expect(res.status).toBe(503);
  });

  test('a host key still cannot post a cert for another host', async () => {
    const res = await cert('h2', hostKey('h1'));
    expect(res.status).toBe(403);
  });
});

describe('the minted key carries a structural host binding', () => {
  test('register stamps api_keys.host_id, not just the name', async () => {
    // authenticate() reads host_id to build AuthCtx.hostId. Deriving it from
    // `name` made a free-text label the identity hostSelfGuard pins to.
    const { res } = await register('host_NEW', BOOTSTRAP);
    expect(res.status).toBe(200);
    const key = inserts.find((i) => i.table === apiKeys);
    expect(key).toBeDefined();
    expect(key!.values.hostId).toBe('host_NEW');
    expect(key!.values.name).toBe('host:host_NEW');
    expect(key!.values.scopes).toEqual(['host:*']);
  });
});
