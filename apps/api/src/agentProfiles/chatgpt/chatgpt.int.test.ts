// ChatGPT sign-in for agent profiles, end to end on a real database and a fake
// OpenAI auth server: the device code, what is stored, what a sandbox gets, the
// refresh (one at a time, rotating), a lost login, and signing in again.
// Nothing here talks to OpenAI.
import { afterAll, beforeAll, expect } from 'bun:test';
import { objectStorageForFile } from '../../test/objectStorage';
objectStorageForFile();
process.env.PT_SECRETS_ACTIVE_KID = 'TESTCHATGPT';
process.env.PT_SECRETS_KEY_TESTCHATGPT = '47'.repeat(32);

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (o: unknown) => `${b64({ alg: 'none' })}.${b64(o)}.c2ln`;
const inS = (s: number) => Math.floor(Date.now() / 1000) + s;

// The fake: a code is approved when the test says so, refresh tokens rotate, and
// a spent one answers refresh_token_reused, as the real one does.
const openai = {
  approved: false, account: 'acct-1', user: 'user-1', n: 0, live: '', refreshes: [] as string[], starts: 0, delayMs: 0, fail: 0, ttl: 8 * 86_400,
};
const issue = () => {
  openai.n++;
  openai.live = `rt-${openai.n}`;
  return {
    access_token: jwt({ exp: inS(openai.ttl), n: openai.n }), refresh_token: openai.live,
    id_token: jwt({ email: 'dev@example.test', 'https://api.openai.com/auth': { chatgpt_account_id: openai.account, chatgpt_user_id: openai.user, chatgpt_plan_type: 'plus' } }),
  };
};
const fake = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  async fetch(r) {
    const path = new URL(r.url).pathname;
    if (path === '/api/accounts/deviceauth/usercode') { openai.starts++; return Response.json({ device_auth_id: `dev-${openai.starts}`, user_code: 'ABCD-1234', interval: '5' }); }
    if (path === '/api/accounts/deviceauth/token') {
      return openai.approved ? Response.json({ authorization_code: 'code-1', code_verifier: 'ver-1', code_challenge: 'x' }) : new Response('{}', { status: 403 });
    }
    if (path !== '/oauth/token') return new Response('', { status: 404 });
    if (r.headers.get('content-type')?.includes('form')) {
      const f = new URLSearchParams(await r.text());
      expect(f.get('code')).toBe('code-1');
      expect(f.get('code_verifier')).toBe('ver-1');
      expect(f.get('redirect_uri')).toEndWith('/deviceauth/callback');
      return Response.json(issue());
    }
    const body = await r.json() as any;
    openai.refreshes.push(body.refresh_token);
    if (openai.delayMs) await Bun.sleep(openai.delayMs);
    if (openai.fail) return new Response('upstream sad', { status: openai.fail });
    if (body.refresh_token !== openai.live) return Response.json({ error: { code: 'refresh_token_reused', message: `${body.refresh_token} was used` } }, { status: 401 });
    return Response.json(issue());
  },
});
process.env.PT_CHATGPT_AUTH_URL = `http://127.0.0.1:${fake.port}`;

const { Hono } = await import('hono');
const { DB_READY, dbTest, intPg } = await import('../../test/integration');
const { makeOrg, makeHost, makeTemplate, cleanupOrg } = await import('../../test/factories');
const { K, __setConfigValueForTest, chatgptSignInEnabled } = await import('../../config');
const { chatgptLoginRoute } = await import('../../api/chatgptLogin');
const { agentProfilesRoute } = await import('../../api/agentProfiles');
const { secretsRoute } = await import('../../api/secrets');
const { sandboxesRoute } = await import('../../api/sandboxes');
const { openSecret } = await import('../../orgSecrets/crypto');
const { expandForCreate } = await import('../service');
const { refreshLogin, refreshPass, regionalEpochPass, rewrapLogins } = await import('./service');
const { loginFiles } = await import('./files');
const { flushAudit } = await import('../../audit');

const pg = intPg();
let org = '', host = '', tpl = '', profile = '';
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'org', orgId: org, orgRole: c.req.header('x-role') ?? 'owner', userId: null, apiKeyId: 'chatgpt-test', scopes: c.req.header('x-scopes')?.split(' ') ?? ['*'] });
  await next();
});
app.route('/v1/secrets/profiles', chatgptLoginRoute);
app.route('/v1/secrets/profiles', agentProfilesRoute);
app.route('/v1/secrets', secretsRoute);
app.route('/v1/sandboxes', sandboxesRoute);
app.notFound((c) => c.json({ error: 'no such route', code: 'not_found' }, 404));   // as server.ts
app.onError((e, c) => c.json({ error: String(e) }, 500));
const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const r = await app.request(path, { method, headers: { 'content-type': 'application/json', ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: r.status, body: await r.json() as any };
};
const P = '/v1/secrets/profiles';
const login = async () => (await pg`SELECT * FROM chatgpt_logins WHERE org_id = ${org} AND status IN ('active', 'signed_out') ORDER BY created_at`) as any[];
const due = (id: string) => pg`UPDATE chatgpt_logins SET refresh_at = now() - interval '1 second' WHERE id = ${id}`;
const stored = async (secretId: string) => {
  const [s] = await pg`SELECT * FROM org_secrets WHERE id = ${secretId}` as any[];
  const [v] = await pg`SELECT value_enc FROM org_secret_versions WHERE secret_id = ${secretId} AND gen = ${s.current_gen}` as any[];
  return { gen: s.current_gen, value: openSecret(v.value_enc, { purpose: 'org_secret.value', orgId: org, secretId, gen: s.current_gen, allow: s.allow, headers: s.headers, onEcho: s.on_echo, mode: s.mode }) };
};
const nOf = (token: string) => JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()).n;
/** Start, approve, finish: what the dashboard does. */
async function signIn(): Promise<any> {
  const s = await call('POST', `${P}/${profile}/chatgpt`);
  expect(s.status).toBe(201);
  openai.approved = true;
  await pg`UPDATE chatgpt_logins SET next_poll_at = now() - interval '1 second' WHERE id = ${s.body.id}`;
  const done = await call('POST', `${P}/${profile}/chatgpt/${s.body.id}`);
  openai.approved = false;
  expect(done.body.status, JSON.stringify(done.body)).toBe('active');
  return done.body;
}

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg); host = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  tpl = await makeTemplate(pg, { state: 'ready', hostId: host });
  await pg`UPDATE templates SET org_id = ${org} WHERE id = ${tpl}`;
  await pg`UPDATE hosts SET cpu_total = 1000, ram_total_mb = 1048576, disk_total_gb = 100000,
    secret_policy_v = 3, proxy_reachable = true, last_heartbeat = now(),
    metadata = ${pg.json({ s3Configured: true, netPolicyV: 2, cpu_used_pct: 1, mem_used_pct: 1, load1: 0 })} WHERE id = ${host}`;
  __setConfigValueForTest(K.BILLING_ENFORCED, false);
  __setConfigValueForTest('flags.chatgpt_sign_in', true);
  __setConfigValueForTest('flags.agent_profiles', true);
  profile = (await call('POST', P, { name: 'team' })).body.id;
});
afterAll(async () => {
  fake.stop(true);
  __setConfigValueForTest('flags.agent_profiles', false);
  __setConfigValueForTest('flags.chatgpt_sign_in', false);
  if (!DB_READY) return pg.end();
  await flushAudit();
  await pg`DELETE FROM chatgpt_logins WHERE org_id = ${org}`;
  await pg`DELETE FROM agent_profiles WHERE org_id = ${org}`;
  await pg`DELETE FROM sandbox_secret_bindings WHERE org_id = ${org}`;
  await pg`DELETE FROM org_secrets WHERE org_id = ${org}`;
  await pg`DELETE FROM host_commands WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
  await pg`DELETE FROM sandbox_spawn_admissions WHERE org_id = ${org}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
  await pg`DELETE FROM templates WHERE org_id = ${org}`;
  await pg`DELETE FROM hosts WHERE id = ${host}`;
  await cleanupOrg(pg, org);
  await pg.end();
});

dbTest('a sign-in shows a code, waits for approval, and stores tokens nobody can read back', async () => {
  expect((await call('POST', `${P}/${profile}/chatgpt`, undefined, { 'x-role': 'member' })).status).toBe(403);
  expect((await call('POST', `${P}/${profile}/chatgpt`, undefined, { 'x-scopes': 'sandbox:sbx_1 secrets:write secrets:use' })).body.code).toBe('sandbox_out_of_scope');
  expect(openai.starts).toBe(0);
  const s = await call('POST', `${P}/${profile}/chatgpt`);
  expect(s.body).toMatchObject({ status: 'pending', user_code: 'ABCD-1234', poll_interval_s: 5 });
  expect(s.body.verification_url).toEndWith('/codex/device');

  await pg`UPDATE chatgpt_logins SET next_poll_at = now() - interval '1 second' WHERE id = ${s.body.id}`;
  expect((await call('POST', `${P}/${profile}/chatgpt/${s.body.id}`)).body.status).toBe('pending');
  // Approved, but asked again before the interval: still pending, and OpenAI is not asked.
  openai.approved = true;
  expect((await call('POST', `${P}/${profile}/chatgpt/${s.body.id}`)).body.status).toBe('pending');
  await pg`UPDATE chatgpt_logins SET next_poll_at = now() - interval '1 second' WHERE id = ${s.body.id}`;
  // Two tabs at once: the code is redeemed once.
  const both = await Promise.all([1, 2].map(() => call('POST', `${P}/${profile}/chatgpt/${s.body.id}`)));
  openai.approved = false;
  expect(both.map((b) => b.body.status)).toContain('active');
  expect(openai.n).toBe(1);

  const [l] = await login();
  const p = (await call('GET', `${P}/${profile}`)).body;
  expect(p.keys.chatgpt).toMatchObject({ secret_id: l.secret_id, secret_name: 'team-chatgpt' });
  const listed = await call('GET', `${P}/chatgpt-logins`);
  expect(listed.body.items).toMatchObject([{ status: 'active', plan: 'plus', email: 'dev@example.test', secret_id: l.secret_id }]);
  const secret = (await call('GET', `/v1/secrets/${l.secret_id}`)).body;
  expect(secret).toMatchObject({ mode: 'placeholder', allow: ['chatgpt.com', 'us.chatgpt.com'], headers: ['authorization'] });
  // No token in any answer, nor in clear in the row.
  const seen = JSON.stringify([both, p, listed, secret, l]);
  expect(seen).not.toContain('rt-1');
  expect(seen).not.toContain((await stored(l.secret_id)).value);
});

dbTest('a create hands the sandbox a placeholder and login files that hold nothing else', async () => {
  const r = await call('POST', '/v1/sandboxes', { template: tpl, name: `cg-${process.pid}`, cpu: 1, ram_mb: 512, disk_gb: 2, wait: false, profile: 'team' });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const [box] = await pg`SELECT env_vars FROM sandboxes WHERE id = ${r.body.id}` as any[];
  const ph = box.env_vars.CHATGPT_PLAN_TOKEN;
  expect(ph).toStartWith('pt_secret_');

  const { chatgpt } = await expandForCreate(org, 'team');
  const files = loginFiles(chatgpt, box.env_vars);
  expect(files.map((f) => f.path)).toEqual(['/root/.codex/auth.json', '/root/.local/share/opencode/auth.json']);
  const codex = JSON.parse(files[0]!.content);
  expect(codex).toMatchObject({ auth_mode: 'chatgpt', tokens: { access_token: ph, account_id: 'acct-1' } });
  expect(Date.parse(codex.last_refresh)).toBeGreaterThan(Date.now() + 365 * 86_400_000);
  const claims = JSON.parse(Buffer.from(codex.tokens.id_token.split('.')[1], 'base64url').toString());
  expect(claims).toEqual({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-1', chatgpt_user_id: 'user-1', chatgpt_plan_type: 'plus' } });
  expect(JSON.parse(files[1]!.content).openai).toMatchObject({ type: 'oauth', access: ph, accountId: 'acct-1' });
  const real = (await stored((await login())[0].secret_id)).value;
  for (const f of files) { expect(f.content).not.toContain('rt-'); expect(f.content).not.toContain(real); expect(f.content).not.toContain('example.test'); }
});

dbTest('a refresh runs once however many ask, rotates both tokens and makes bound sandboxes re-lease', async () => {
  const [l] = await login();
  const before = await stored(l.secret_id);
  const [epoch] = await pg`SELECT id, secrets_epoch FROM sandboxes WHERE org_id = ${org}` as any[];
  expect(await refreshLogin(l.id)).toBe('skipped');   // not due: 8 days left
  await due(l.id);
  openai.delayMs = 100; openai.refreshes = [];
  const all = await Promise.all(Array.from({ length: 6 }, () => refreshLogin(l.id)));
  openai.delayMs = 0;
  expect(all.filter((r) => r === 'refreshed').length).toBe(1);
  expect(openai.refreshes).toEqual(['rt-1']);
  const after = await stored(l.secret_id);
  expect(after.gen).toBe(before.gen + 1);
  expect(nOf(after.value)).toBe(nOf(before.value) + 1);
  const [e2] = await pg`SELECT secrets_epoch FROM sandboxes WHERE id = ${epoch.id}` as any[];
  expect(Number(e2.secrets_epoch)).toBeGreaterThan(Number(epoch.secrets_epoch));
  // Due again a day ahead of the 8-day expiry, through the pass this time; versions do not pile up.
  const [now] = await login();
  expect(now.access_expires_at.getTime() - now.refresh_at.getTime()).toBe(86_400_000);
  await due(l.id);
  await refreshPass();
  expect(openai.refreshes).toEqual(['rt-1', 'rt-2']);
  const [{ n }] = await pg`SELECT count(*)::int AS n FROM org_secret_versions WHERE secret_id = ${l.secret_id}` as any[];
  expect(n).toBe(2);
});

dbTest('an OpenAI outage is retried; a refused refresh token asks for a new sign-in, which running sandboxes pick up', async () => {
  const [l] = await login();
  await due(l.id);
  openai.fail = 503;
  expect(await refreshLogin(l.id)).toBe('retry');
  openai.fail = 0;
  expect((await login())[0]).toMatchObject({ status: 'active', refresh_failures: 1, claim_id: null });

  const good = openai.live;
  openai.live = 'someone-else-used-it';
  await due(l.id);
  expect(await refreshLogin(l.id)).toBe('signed_out');
  openai.live = good;
  const [lost] = await login();
  expect(lost).toMatchObject({ status: 'signed_out', error: 'refresh_token_reused', refresh_enc: null });
  expect((await call('GET', `${P}/chatgpt-logins`)).body.items[0].status).toBe('signed_out');

  const gen = (await stored(l.secret_id)).gen;
  const again = await signIn();
  expect(again).toMatchObject({ id: l.id, secret_id: l.secret_id });   // same account, same secret
  expect((await stored(l.secret_id)).gen).toBe(gen + 1);
  await due(l.id);
  expect(await refreshLogin(l.id)).toBe('refreshed');
});

dbTest('another account gets its own secret; a deleted secret takes its refresh token with it', async () => {
  const [old] = await login();
  openai.account = 'acct-2';
  const s = await signIn();
  expect(s.secret_id).not.toBe(old.secret_id);
  expect((await call('GET', `${P}/${profile}`)).body.keys.chatgpt.secret_id).toBe(s.secret_id);
  expect((await login()).length).toBe(2);
  expect((await call('DELETE', `/v1/secrets/${old.secret_id}`)).status).toBe(200);
  await refreshPass();
  expect((await login()).map((l) => l.secret_id)).toEqual([s.secret_id]);
});

dbTest('a pasted access token reaches Codex through its login file, and only a real sign-in can be the plan', async () => {
  const tok = (await call('POST', '/v1/secrets', { name: 'cg-pat', mode: 'placeholder', allow: ['chatgpt.com', 'us.chatgpt.com', 'auth.openai.com'], value: 'at-test' })).body;
  expect((await call('PATCH', `${P}/${profile}`, { keys: { chatgpt: tok.id } })).body.code).toBe('not_a_sign_in');
  expect((await call('PATCH', `${P}/${profile}`, { keys: { 'chatgpt-token': tok.id }, agents: { codex: { provider: 'chatgpt-token' } } })).status).toBe(200);
  const { secrets, chatgpt } = await expandForCreate(org, 'team');
  expect(secrets.map((x) => x.alias).sort()).toEqual(['CHATGPT_ACCESS_TOKEN', 'CHATGPT_PLAN_TOKEN']);
  const files = loginFiles(chatgpt, { CHATGPT_ACCESS_TOKEN: 'pt_secret_A', CHATGPT_PLAN_TOKEN: 'pt_secret_B', CODEX_HOME: '/data/codex/' });
  expect(files[0]!.path).toBe('/data/codex/auth.json');
  expect(JSON.parse(files[0]!.content)).toEqual({ auth_mode: 'personalAccessToken', OPENAI_API_KEY: null, personal_access_token: 'pt_secret_A' });
  expect(JSON.parse(files[1]!.content).openai.access).toBe('pt_secret_B');
});

dbTest('beside an OpenAI key, Codex on a ChatGPT login gets no CODEX_API_KEY, which would win over the login', async () => {
  const key = (await call('POST', '/v1/secrets', { name: 'cg-openai', mode: 'placeholder', allow: ['api.openai.com'], value: 'sk-test' })).body;
  const aliases = async (provider: string) => {
    expect((await call('PATCH', `${P}/${profile}`, { keys: { openai: key.id }, agents: { codex: { provider } } })).status).toBe(200);
    const { secrets, chatgpt } = await expandForCreate(org, 'team');
    return [secrets.map((x) => x.alias).filter((x) => x!.endsWith('_API_KEY')).sort(), chatgpt.some((d) => d.agent === 'codex')];
  };
  expect(await aliases('chatgpt')).toEqual([['OPENAI_API_KEY'], true]);
  expect(await aliases('openai')).toEqual([['CODEX_API_KEY', 'OPENAI_API_KEY'], false]);
  // One login per profile: another account's token cannot stand in for the one the login file names.
  const { chatgpt } = (await call('GET', `${P}/${profile}`)).body.keys;
  expect((await call('PATCH', `${P}/${profile}`, { keys: { chatgpt: [chatgpt.secret_id, key.id] } })).body.code).toBe('key_limit');
  await call('PATCH', `${P}/${profile}`, { keys: { openai: null }, agents: { codex: { provider: 'chatgpt' } } });
});

dbTest('a region with its own database re-leases its sandboxes once per new value', async () => {
  const [l] = await login();
  const [box] = await pg`SELECT id FROM sandboxes WHERE org_id = ${org}` as any[];
  await pg`INSERT INTO sandbox_secret_bindings (id, sandbox_id, org_id, secret_id, env_name, placeholder)
    VALUES (${`sb_${process.pid}`}, ${box.id}, ${org}, ${l.secret_id}, 'X_TOKEN', ${`pt_secret_${process.pid}`})`;
  const epoch = async () => Number(((await pg`SELECT secrets_epoch FROM sandboxes WHERE id = ${box.id}`) as any[])[0].secrets_epoch);
  const e0 = await epoch();
  await regionalEpochPass();
  expect(await epoch()).toBe(e0 + 1);
  await regionalEpochPass();
  expect(await epoch()).toBe(e0 + 1);
});

dbTest('a key rotation carries the refresh tokens over', async () => {
  const [l] = await login();
  const { resetKeyringCache } = await import('../../orgSecrets/crypto');
  process.env.PT_SECRETS_KEY_TESTCHATGPT2 = '48'.repeat(32);
  process.env.PT_SECRETS_ACTIVE_KID = 'TESTCHATGPT2';
  resetKeyringCache();
  expect((await rewrapLogins()).failed).toBe(0);
  expect((await login())[0].refresh_enc.kid).toBe('TESTCHATGPT2');
  await due(l.id);
  expect(await refreshLogin(l.id)).toBe('refreshed');
});

dbTest('off, the providers are not listed, cannot be connected, and a create goes out without them', async () => {
  __setConfigValueForTest('flags.chatgpt_sign_in', false);
  const cat = (await call('GET', `${P}/catalog`)).body;
  expect(JSON.stringify(cat)).not.toContain('chatgpt');
  expect((await call('POST', `${P}/${profile}/chatgpt`)).body.code).toBe('chatgpt_sign_in_off');
  expect(await expandForCreate(org, 'team')).toMatchObject({ secrets: [], chatgpt: [] });
  __setConfigValueForTest('flags.chatgpt_sign_in', true);
});

dbTest('ChatGPT sign-in needs agent profiles too: without them its routes do not exist, whatever its own flag says', async () => {
  __setConfigValueForTest('flags.agent_profiles', false);
  try {
    expect(chatgptSignInEnabled(org)).toBe(false);
    for (const [method, path] of [['GET', `${P}/chatgpt-logins`], ['POST', `${P}/${profile}/chatgpt`], ['POST', `${P}/${profile}/chatgpt/x`]] as const) {
      const r = await call(method, path);
      expect({ path, ...r }).toEqual({ path, status: 404, body: { error: 'no such route', code: 'not_found' } });
    }
  } finally { __setConfigValueForTest('flags.agent_profiles', true); }
  expect((await call('GET', `${P}/chatgpt-logins`)).status).toBe(200);
});
