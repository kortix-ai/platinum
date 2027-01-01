// Local secret locks cover CREATE's binding writes and initial boot policy.
import { beforeAll, afterAll, expect, spyOn } from 'bun:test';
import { sql } from 'drizzle-orm';
import { objectStorageForFile } from '../test/objectStorage';
objectStorageForFile();
process.env.PT_SECRETS_ACTIVE_KID = 'TESTCREATE';
process.env.PT_SECRETS_KEY_TESTCREATE = '42'.repeat(32);
const { Hono } = await import('hono');
const { DB_READY, dbTest, intPg } = await import('../test/integration');
const { makeOrg, makeHost, makeTemplate, cleanupOrg } = await import('../test/factories');
const { K, setConfig } = await import('../config');
const secrets = await import('./sandboxSecrets');
const command = await import('../hostCommandPolicy');
const { sandboxesRoute } = await import('./sandboxes');
const { effectivePolicy } = await import('./network');
const { db } = await import('../db/client');
const { flushAudit } = await import('../audit');
const pg = intPg();
let org = '', host = '', tpl = '', secret = '', secondSecret = '', seq = 0;
const flags = [K.ORG_OVERRIDES, K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, K.SPAWN_RESERVE_BEFORE_TX, K.COLLAPSE_SPAWN_TX, K.BILLING_ENFORCED];
let saved: any[] = [];
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: org, orgRole: 'owner', userId: null, apiKeyId: 'secret-create-test', scopes: ['*'] }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));
const create = (attached: string[] = [secret], query = '') => app.request(`/v1/sandboxes${query}`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': `secret-create-${process.pid}-${++seq}` },
  body: JSON.stringify({ template: tpl, name: `secret-create-${process.pid}-${seq}`, cpu: 1, ram_mb: 512, disk_gb: 2, wait: false, secrets: attached }) });
async function counts() {
  const [r] = await pg`SELECT cpu_allocated,
    (SELECT count(*)::int FROM sandboxes WHERE org_id = ${org}) AS boxes,
    (SELECT count(*)::int FROM sandbox_secret_bindings WHERE org_id = ${org}) AS bindings,
    (SELECT count(*)::int FROM host_commands WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})) AS commands,
    (SELECT count(*)::int FROM sandbox_idempotency_keys WHERE org_id = ${org}) AS keys,
    (SELECT count(*)::int FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})) AS anchors
    FROM hosts WHERE id = ${host}`;
  return r;
}
beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg); host = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  tpl = await makeTemplate(pg, { state: 'ready', hostId: host });
  await pg`UPDATE templates SET org_id = ${org} WHERE id = ${tpl}`;
  await pg`UPDATE hosts SET cpu_total = 1000, ram_total_mb = 1048576, disk_total_gb = 100000,
    secret_policy_v = 2, proxy_reachable = true, last_heartbeat = now(),
    metadata = ${pg.json({ s3Configured: true, netPolicyV: 2, cpu_used_pct: 1, mem_used_pct: 1, load1: 0 })} WHERE id = ${host}`;
  secret = `sec_${String(process.pid).padStart(26, '0')}`;
  await pg`INSERT INTO org_secrets (id, org_id, name, allow, headers) VALUES (${secret}, ${org}, 'test-create', ${pg.json(['api.example.com'])}, ${pg.json(['authorization'])})`;
  secondSecret = `sec_${String(process.pid + 1).padStart(26, '0')}`;
  await pg`INSERT INTO org_secrets (id, org_id, name, allow, headers) VALUES (${secondSecret}, ${org}, 'test-create-second', ${pg.json(['second.example.com'])}, ${pg.json(['x-api-key'])})`;
  saved = await pg`SELECT key, value FROM app_config WHERE key = ANY(${flags})`;
  await setConfig(K.ORG_OVERRIDES, { ...(saved.find(r => r.key === K.ORG_OVERRIDES)?.value ?? {}), [org]: { tier: 'enterprise', inflight: 1000 } }, 'secret-create-test');
  for (const key of flags.filter(k => k !== K.ORG_OVERRIDES)) await setConfig(key, key !== K.BILLING_ENFORCED, 'secret-create-test');
});
afterAll(async () => {
  if (!DB_READY) return pg.end();
  await flushAudit();
  await pg`DELETE FROM sandbox_secret_bindings WHERE org_id = ${org}`;
  await pg`DELETE FROM org_secrets WHERE org_id = ${org}`;
  await pg`DELETE FROM sandbox_idempotency_keys WHERE org_id = ${org}`;
  await pg`DELETE FROM host_commands WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
  await pg`DELETE FROM sandbox_spawn_admissions WHERE org_id = ${org}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
  await pg`DELETE FROM templates WHERE org_id = ${org}`;
  await pg`DELETE FROM hosts WHERE id = ${host}`;
  await cleanupOrg(pg, org);
  for (const key of flags) {
    const row = saved.find(r => r.key === key);
    if (row) await setConfig(key, row.value, 'secret-create-restore'); else await pg`DELETE FROM app_config WHERE key = ${key}`;
  }
  await pg.end();
});

dbTest('initial boot policy equals live persisted binding derivation', async () => {
  const r = await create(); expect(r.status, await r.clone().text()).toBe(201);
  const id = (await r.json() as any).id;
  const [c] = await pg`SELECT payload FROM host_commands WHERE sandbox_id = ${id}`;
  expect(c.payload.egress).toMatchObject((await db.transaction(tx => effectivePolicy(tx, id, null)))!);
  const [b] = await pg`SELECT placeholder FROM sandbox_secret_bindings WHERE sandbox_id = ${id}`;
  expect(c.payload.egress.rules).toEqual([{ host: 'api.example.com', headers: { authorization: b.placeholder } }]);
});

dbTest('locked routing blocks concurrent edits until CREATE commits', async () => {
  const original = secrets.resolveAttachSet;
  let observed = false;
  const resolve = spyOn(secrets, 'resolveAttachSet').mockImplementation(async (...args) => {
    const rows = await original(...args);
    if (args[3]?.forUpdate) {
      try {
        await pg.begin(async tx => { await tx`SET LOCAL lock_timeout = '100ms'`; await tx`UPDATE org_secrets SET allow = ${pg.json(['other.example.com'])} WHERE id = ${secret}`; });
        throw new Error('routing edit escaped locked resolve');
      } catch (e: any) { expect(e.code).toBe('55P03'); observed = true; }
    }
    return rows;
  });
  try {
    const r = await create(); expect(r.status, await r.clone().text()).toBe(201); expect(observed).toBe(true);
    await pg`UPDATE org_secrets SET allow = ${pg.json(['api.example.com'])} WHERE id = ${secret}`;
  } finally { resolve.mockRestore(); }
});

dbTest('deletion after unlocked precheck refuses without create residue', async () => {
  const original = secrets.resolveAttachSet, before = await counts();
  const resolve = spyOn(secrets, 'resolveAttachSet').mockImplementation(async (...args) => {
    const rows = await original(...args);
    if (!args[3]?.forUpdate) await pg`UPDATE org_secrets SET deleted_at = now() WHERE id = ${secret}`;
    return rows;
  });
  try {
    const r = await create(); expect(r.status, await r.clone().text()).toBe(404); expect(await counts()).toEqual(before);
  } finally { resolve.mockRestore(); await pg`UPDATE org_secrets SET deleted_at = NULL WHERE id = ${secret}`; }
});

dbTest('command failure after deriving the policy rolls bindings and all parent writes back', async () => {
  const before = await counts();
  const enqueue = spyOn(command, 'enqueueSpawnAndCommit').mockImplementation(async () => { throw new Error('injected-before-commit'); });
  try {
    const r = await create(); expect(r.status).toBe(500); expect(await counts()).toEqual(before);
  } finally { enqueue.mockRestore(); }
});

// Exercise a set, not just the one-row case: every stored identity/placeholder
// must feed the initial command, including after batching the binding INSERT.
dbTest('multi-secret create preserves exact persisted policy and placeholder identities', async () => {
  const r = await create([secret, secondSecret]); expect(r.status, await r.clone().text()).toBe(201);
  const id = (await r.json() as any).id;
  const bindings = await pg`SELECT id, secret_id, placeholder FROM sandbox_secret_bindings WHERE sandbox_id = ${id}`;
  expect(bindings).toHaveLength(2);
  expect(new Set(bindings.map(b => b.id)).size).toBe(2);
  expect(new Set(bindings.map(b => b.placeholder)).size).toBe(2);
  const [c] = await pg`SELECT payload FROM host_commands WHERE sandbox_id = ${id}`;
  expect(c.payload.egress).toMatchObject((await db.transaction(tx => effectivePolicy(tx, id, null)))!);
  expect(c.payload.egress.rules).toEqual([
    { host: 'api.example.com', headers: { authorization: bindings.find(b => b.secret_id === secret)!.placeholder } },
    { host: 'second.example.com', headers: { 'x-api-key': bindings.find(b => b.secret_id === secondSecret)!.placeholder } },
  ]);
});

dbTest('second binding constraint failure rolls back first binding and parent writes', async () => {
  const before = await counts();
  // Only this org's injected alias is rejected; concurrent suites are unaffected.
  const fn = `secret_batch_refuse_${process.pid}`;
  await pg.unsafe(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.org_id = '${org}' AND NEW.env_name = 'test-create-second' THEN
      RAISE EXCEPTION 'injected second binding failure' USING ERRCODE = '23514';
    END IF; RETURN NEW; END $$`);
  await pg.unsafe(`CREATE TRIGGER ${fn} BEFORE INSERT ON sandbox_secret_bindings FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
  try {
    const r = await create([secret, secondSecret]); expect(r.status).toBe(500);
    expect((await r.json() as any).error).toContain('injected second binding failure');
    expect(await counts()).toEqual(before);
  } finally {
    await pg.unsafe(`DROP TRIGGER ${fn} ON sandbox_secret_bindings`);
    await pg.unsafe(`DROP FUNCTION ${fn}()`);
  }
});

dbTest('parent INSERT failure drains concurrent secret resolution and rolls back capacity', async () => {
  const before = await counts();
  const fn = `secret_parent_refuse_${process.pid}`;
  await pg.unsafe(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.org_id = '${org}' THEN RAISE EXCEPTION 'injected parent failure' USING ERRCODE = '23514';
    END IF; RETURN NEW; END $$`);
  await pg.unsafe(`CREATE TRIGGER ${fn} BEFORE INSERT ON sandboxes FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
  try {
    const r = await create([secret, secondSecret]); expect(r.status).toBe(500);
    expect(await counts()).toEqual(before);
  } finally {
    await pg.unsafe(`DROP TRIGGER ${fn} ON sandboxes`);
    await pg.unsafe(`DROP FUNCTION ${fn}()`);
  }
  // A released connection must not carry aborted or still-running work into
  // the next CREATE; its credential policy still matches the stored rows.
  const retry = await create([secret, secondSecret]);
  expect(retry.status, await retry.clone().text()).toBe(201);
});

dbTest('committed secret response matches GET and keeps missing-secret bindings visible', async () => {
  const r = await create([secret, secondSecret]);
  expect(r.status, await r.clone().text()).toBe(201);
  const body: any = await r.json(), id = body.id;
  const read = await app.request(`/v1/sandboxes/${id}/secrets`);
  expect(read.status).toBe(200);
  // SQL row order is not an API guarantee (the joined plan can differ from
  // GET's two reads); compare unordered descriptors/domains by identity.
  const canonical = (view: any) => ({ ...view,
    secrets: [...view.secrets].sort((a, b) => a.binding_id.localeCompare(b.binding_id)),
    implied_egress: { ...view.implied_egress, credential_hosts: [...view.implied_egress.credential_hosts].sort() },
  });
  expect(canonical(body.secrets)).toEqual(canonical(await read.json()));
  try {
    await pg`UPDATE org_secrets SET deleted_at = now() WHERE id = ${secret}`;
    const missing: any = await secrets.sandboxSecretsState(id);
    expect(missing.secrets).toHaveLength(2);
    expect(missing.secrets.find((b: any) => b.secret_id === secret)).toMatchObject({ secret_name: null, state: 'unavailable', hosts: [], gen: null });
    expect(missing.implied_egress.rules['api.example.com']).toBeUndefined();
    expect(JSON.stringify(missing)).not.toContain('pt_secret_');
    await pg`UPDATE sandbox_secret_bindings SET revoked_at = now() WHERE sandbox_id = ${id} AND secret_id = ${secret}`;
    const revoked: any = await secrets.sandboxSecretsState(id);
    expect(revoked.secrets).toHaveLength(1);
    expect(revoked.secrets[0].secret_id).toBe(secondSecret);
    await pg`UPDATE org_secrets SET allow = ${pg.json(['edited.example.com'])}, current_gen = current_gen + 1 WHERE id = ${secondSecret}`;
    const edited: any = await secrets.sandboxSecretsState(id);
    expect(edited.secrets[0].hosts).toEqual(['edited.example.com']);
    expect(edited.secrets[0].gen).toBe(2);
    expect(edited.implied_egress.rules['edited.example.com']).toEqual(['x-api-key']);
  } finally {
    await pg`UPDATE org_secrets SET deleted_at = NULL WHERE id = ${secret}`;
    await pg`UPDATE org_secrets SET allow = ${pg.json(['second.example.com'])}, current_gen = 1 WHERE id = ${secondSecret}`;
  }
});

dbTest('local locked binding reply does not gate terminal enqueue, but CREATE drains it', async () => {
  const pipeline = await import('../db/pipeline');
  const originalOrder = pipeline.inOrder, originalEnqueue = command.enqueueSpawnAndCommit;
  let release!: () => void, reached!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const atEnqueue = new Promise<void>(resolve => { reached = resolve; });
  let bindingDispatched = false, replied = false, completed = false;
  const order = spyOn(pipeline, 'inOrder').mockImplementation((tx, queries) => {
    const replies = originalOrder(tx, queries);
    return replies.map((reply, i) => {
      const q = queries[i] as any;
      if (!q.toSQL || !/insert into "sandbox_secret_bindings"/i.test(q.toSQL().sql)) return reply;
      bindingDispatched = true;
      return Promise.resolve(reply).then(async rows => { await gate; replied = true; return rows; });
    });
  });
  const enqueue = spyOn(command, 'enqueueSpawnAndCommit').mockImplementation(async (...args) => {
    reached(); return originalEnqueue(...args);
  });
  const creating = Promise.resolve(create([secret, secondSecret])).then(r => { completed = true; return r; });
  try {
    await Promise.race([atEnqueue, creating.then(() => { throw new Error('CREATE ended before enqueue'); })]);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(bindingDispatched).toBe(true);
    expect(replied).toBe(false);
    expect(completed).toBe(false);
  } finally {
    release(); await creating; order.mockRestore(); enqueue.mockRestore();
  }
  const r = await creating;
  expect(r.status, await r.clone().text()).toBe(201);
  expect(replied).toBe(true);
  const id = (await r.json() as any).id;
  const [{ n }] = await pg`SELECT count(*)::int AS n FROM sandbox_secret_bindings WHERE sandbox_id = ${id}`;
  expect(n).toBe(2);
});


dbTest('secret projections run after COMMIT and failed replies fall back without duplicate creation', async () => {
  const original = command.enqueueSpawnAndCommit;
  let registered = 0;
  const enqueue = spyOn(command, 'enqueueSpawnAndCommit').mockImplementation(async (args, tx, dispatch) => {
    const register = tx.setCommitTail.bind(tx);
    tx.setCommitTail = (token, queries) => {
      registered = queries.length;
      // Prove these are outside the write transaction: a query failure there
      // would roll back the command and bindings, not permit fallback readback.
      return register(token, [queries[0]!, sql`SELECT 1/0`, ...queries.slice(2)]);
    };
    return original(args, tx, dispatch);
  });
  try {
    const r = await create([secret, secondSecret]);
    expect(r.status, await r.clone().text()).toBe(201);
    const body: any = await r.json();
    expect(registered).toBe(3); // audit, fresh state, committed binding/secret join
    expect(body.secrets.secrets).toHaveLength(2);
    expect(JSON.stringify(body.secrets)).not.toContain('pt_secret_');
    expect(await pg`SELECT id FROM host_commands WHERE sandbox_id = ${body.id}`).toHaveLength(1);
    expect(await pg`SELECT id FROM sandbox_secret_bindings WHERE sandbox_id = ${body.id}`).toHaveLength(2);
    expect(await pg`SELECT id FROM audit_events WHERE resource_id = ${body.id} AND action = 'sandbox.create'`).toHaveLength(1);
  } finally { enqueue.mockRestore(); }
});

dbTest('wait query keeps the live secret read after waiting rather than the immediate commit tail', async () => {
  const original = command.enqueueSpawnAndCommit;
  let registered = 0;
  const enqueue = spyOn(command, 'enqueueSpawnAndCommit').mockImplementation(async (args, tx, dispatch) => {
    const register = tx.setCommitTail.bind(tx);
    tx.setCommitTail = (token, queries) => { registered = queries.length; return register(token, queries); };
    return original(args, tx, dispatch);
  });
  try {
    const r = await create([secret], '?wait_for_state=provisioning');
    expect(r.status, await r.clone().text()).toBe(201);
    expect(registered).toBe(1);
    expect((await r.json() as any).secrets.secrets).toHaveLength(1);
  } finally { enqueue.mockRestore(); }
});

// A chunked template uses the external short reservation rather than pinning
// placement inside the spawn transaction. Keep legacy pinned coverage above.
async function earlySecretCreate<T>(fn: () => Promise<T>): Promise<T> {
  // A distinct template identity avoids lookupTemplate's five-second cache of
  // the pinned template exercised above; never sleep to manufacture freshness.
  const pinned = tpl;
  tpl = await makeTemplate(pg, { state: 'ready', hostId: null });
  await pg`UPDATE templates SET org_id = ${org}, manifest_s3_key = 'test/early-secret/manifest.json' WHERE id = ${tpl}`;
  try { return await fn(); }
  finally { tpl = pinned; } // org cleanup removes the extra fixture templates
}

dbTest('early locked secret wave precedes parents and parent replies do not gate terminal enqueue', async () => earlySecretCreate(async () => {
  const pipeline = await import('../db/pipeline');
  const originalOrder = pipeline.inOrder, originalResolve = secrets.resolveAttachSet, originalEnqueue = command.enqueueSpawnAndCommit;
  let locked = false, parentSent = false, completed = false, replied = false;
  let release!: () => void, reached!: () => void;
  const gate = new Promise<void>(r => { release = r; }), atEnqueue = new Promise<void>(r => { reached = r; });
  const resolving = spyOn(secrets, 'resolveAttachSet').mockImplementation(async (...args) => {
    if (args[3]?.forUpdate) expect(parentSent).toBe(false);
    const rows = await originalResolve(...args);
    if (args[3]?.forUpdate) locked = true;
    return rows;
  });
  const ordered = spyOn(pipeline, 'inOrder').mockImplementation((tx, queries) => {
    const replies = originalOrder(tx, queries);
    return replies.map((reply, i) => {
      const q = queries[i] as any;
      if (!q.toSQL || !/insert into "sandboxes"/i.test(q.toSQL().sql)) return reply;
      parentSent = true;
      return Promise.resolve(reply).then(async rows => { await gate; replied = true; return rows; });
    });
  });
  const enqueue = spyOn(command, 'enqueueSpawnAndCommit').mockImplementation(async (...args) => {
    expect(locked).toBe(true); reached(); return originalEnqueue(...args);
  });
  const creating = Promise.resolve(create([secret, secondSecret])).then(r => { completed = true; return r; });
  try {
    await Promise.race([atEnqueue, creating.then(() => { throw new Error('CREATE ended before enqueue'); }), Bun.sleep(2500).then(() => { throw new Error('enqueue barrier timed out'); })]);
    expect(parentSent).toBe(true); expect(replied).toBe(false); expect(completed).toBe(false);
  } finally { release(); await creating; enqueue.mockRestore(); ordered.mockRestore(); resolving.mockRestore(); }
  const r = await creating;
  expect(r.status, await r.clone().text()).toBe(201); expect(replied).toBe(true);
  const id = (await r.json() as any).id;
  const [c] = await pg`SELECT payload FROM host_commands WHERE sandbox_id = ${id}`;
  expect(c.payload.egress).toMatchObject((await db.transaction(tx => effectivePolicy(tx, id, null)))!);
}));

for (const failure of ['deleted-secret', 'parent-constraint'] as const) dbTest(`early locked secret ${failure} drains and rolls back all writes`, async () => earlySecretCreate(async () => {
  const before = await counts(), fn = `early_secret_parent_refuse_${process.pid}`;
  let resolving: ReturnType<typeof spyOn> | undefined;
  if (failure === 'deleted-secret') {
    const original = secrets.resolveAttachSet;
    resolving = spyOn(secrets, 'resolveAttachSet').mockImplementation(async (...args) => {
      const rows = await original(...args);
      if (!args[3]?.forUpdate) await pg`UPDATE org_secrets SET deleted_at = now() WHERE id = ${secret}`;
      return rows;
    });
  } else {
    await pg.unsafe(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.org_id = '${org}' THEN RAISE EXCEPTION 'early parent failure' USING ERRCODE = '23514'; END IF;
      RETURN NEW; END $$`);
    await pg.unsafe(`CREATE TRIGGER ${fn} BEFORE INSERT ON sandboxes FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
  }
  try {
    const r = await create([secret, secondSecret]);
    expect(r.status).toBe(failure === 'deleted-secret' ? 404 : 500);
    if (failure === 'parent-constraint') expect(await r.text()).toContain('early parent failure');
    // External autocommit reservations are deliberately reconciled after any
    // thrown spawn transaction, including definitive rollbacks (existing rule).
    expect(await counts()).toEqual({ ...before, cpu_allocated: before.cpu_allocated + 1 });
  } finally {
    resolving?.mockRestore();
    await pg`UPDATE org_secrets SET deleted_at = NULL WHERE id = ${secret}`;
    if (failure === 'parent-constraint') {
      await pg.unsafe(`DROP TRIGGER ${fn} ON sandboxes`); await pg.unsafe(`DROP FUNCTION ${fn}()`);
    }
  }
  expect((await create([secret, secondSecret])).status).toBe(201);
}));

dbTest('authenticated opening precheck keeps authoritative lock and replay priority', async () => {
  const { prefetchSandboxCreateOpening } = await import('../sandboxCreateOpening');
  const { __resetBucketsForTest } = await import('../rateLimit');
  const request = new Request('http://local/v1/sandboxes', {
    method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': `opening-${process.pid}-${++seq}` },
    body: JSON.stringify({ template: tpl, name: `opening-${process.pid}-${seq}`, cpu: 1, ram_mb: 512, disk_gb: 2, wait: false, secrets: [secret] }),
  });
  const principal: any = { role: 'org', orgId: org, orgRole: 'owner', apiKeyId: 'secret-create-test', scopes: ['*'] };
  const run = async () => {
    __resetBucketsForTest();
    const req = request.clone() as unknown as globalThis.Request;
    prefetchSandboxCreateOpening(req, org, ['*'], principal.apiKeyId, principal);
    return app.request(req);
  };
  const original = secrets.resolveAttachSet;
  const locks: boolean[] = [];
  const spy = spyOn(secrets, 'resolveAttachSet').mockImplementation(async (...args) => {
    locks.push(!!args[3]?.forUpdate); return original(...args);
  });
  try {
    const created = await run(); expect(created.status, await created.clone().text()).toBe(201);
    const id = (await created.json() as any).id;
    expect(locks).toEqual([false, true]);
    await pg`UPDATE org_secrets SET deleted_at = now() WHERE id = ${secret}`;
    const replay = await run(); expect(replay.status, await replay.clone().text()).toBe(200);
    expect((await replay.json() as any).id).toBe(id);
    // The unused failed cheap read was drained, not judged ahead of replay.
    expect(locks).toEqual([false, true, false]);
  } finally {
    spy.mockRestore();
    await pg`UPDATE org_secrets SET deleted_at = NULL WHERE id = ${secret}`;
  }
});
