// Child process for apps/shell.int.test.ts: the REAL server, and in the place of a host-agent a TLS listener that speaks
// its terminal tunnel (test/terminalEarlyKeysProbe.ts has the same) and answers what is typed. Hono's app.request() makes
// no upgrade, so only a real socket can show that one opens, what it says and when it ends.
//
// Prints one JSON line per probe; the parent asserts on them.
import postgres from 'postgres';
import { execFileSync } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'pt-app-shell-'));
execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', join(dir, 'host.key'), '-out', join(dir, 'host.crt'),
  '-days', '2', '-subj', '/CN=pt-app-shell', '-addext', 'subjectAltName=IP:127.0.0.1', '-addext', 'basicConstraints=critical,CA:TRUE'], { stdio: 'ignore' });
writeFileSync(join(dir, 'ca.pem'), readFileSync(join(dir, 'host.crt')));

/** Every tunnel that was opened: the VM it is to, and its socket, to end the shell from the guest's side. */
const tunnels: { vm: string; end(): void; show(): void }[] = [];
const host = Bun.listen<{ head: string; up: boolean }>({
  hostname: '127.0.0.1', port: 0, tls: { cert: readFileSync(join(dir, 'host.crt')), key: readFileSync(join(dir, 'host.key')) },
  socket: {
    open(s) { s.data = { head: '', up: false }; },
    data(s, chunk) {
      const text = new TextDecoder().decode(chunk);
      if (s.data.up && text === 'quiet') return;
      if (s.data.up) { s.write(`<${text}>`); return; }
      s.data.head += text;
      if (!s.data.head.includes('\r\n\r\n')) return;
      s.data.up = true;
      tunnels.push({ vm: /vsock-rpc-pty\/(\S+)/.exec(s.data.head)?.[1] ?? '', end: () => s.end(), show: () => { s.write('.'); } });
      const ack = new TextEncoder().encode('{"ok":true,"exit_code":0}'), frame = new Uint8Array(4 + ack.length);
      new DataView(frame.buffer).setUint32(0, ack.length); frame.set(ack, 4);
      s.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: aec-pty\r\nConnection: Upgrade\r\n\r\n'); s.write(frame); s.write('$ ');
    },
  },
});
Object.assign(process.env, { PORT: '0', PT_VSOCK_PROXY_CA: join(dir, 'ca.pem'), PT_VSOCK_PROXY_PORT: String(host.port), PT_VSOCK_PROXY_TOKEN: 'app-shell-proxy-token', PT_BAUTH_SECRET: 'test-only-'.padEnd(48, 'x') });

const pg = postgres(process.env.DATABASE_URL!, { max: 4 });
const { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } = await import('./factories');
const { K, patchOrgOverride, setConfig } = await import('../config');
const ORG = await makeOrg(pg), OTHER = await makeOrg(pg), TPL = await makeTemplate(pg), HOST = await makeHost(pg, { state: 'ready' });
await pg`UPDATE hosts SET public_ip = '127.0.0.1', internal_ip = NULL WHERE id = ${HOST}`;
await setConfig(K.APPS_ENABLED, true, 'app-shell-test');
for (const org of [ORG, OTHER]) await patchOrgOverride(org, { set: { apps: true } }, 'app-shell-test');
const keyOf = async (org: string, scopes: string[], user: string | null = null) => {
  const pub = `sh${randomBytes(5).toString('hex')}`, token = `pt_live_${pub}_${randomBytes(16).toString('hex')}`;
  await pg`INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name, user_id) VALUES (${`key_${pub}`}, ${org}, ${`pt_live_${pub}`}, ${createHash('sha256').update(token).digest('hex')}, ${pg.json(scopes)}, 'app shell test', ${user})`;
  return token;
};
const vmOf = async () => {
  const vm = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'running' });
  await pg`UPDATE sandboxes SET runtime = 'microvm' WHERE id = ${vm}`;
  return vm;
};
let n = 0;
/** A live app: its id, its VM, and the switch to another release in another VM. */
async function liveApp(more: Record<string, unknown> = {}) {
  const id = `app_shell${++n}x${process.pid}`, vm = await vmOf();
  await pg`INSERT INTO apps ${pg({ id, org_id: ORG, slug: `shell-${n}-${process.pid}`, source: pg.json({ kind: 'image', image: 'web:1' }) as any, port: 80, ...more })}`;
  const release = async (seq: number, on: string) => {
    await pg`INSERT INTO app_deployments (id, app_id, org_id, seq, source, status, sandbox_id) VALUES (${`dpl_${id}_${seq}`}, ${id}, ${ORG}, ${seq}, '{"kind": "image", "image": "web:1"}', 'live', ${on})`;
    await pg`UPDATE apps SET current_sandbox_id = ${on}, current_deployment_id = ${`dpl_${id}_${seq}`}, current_seq = ${seq}, state = 'running' WHERE id = ${id}`;
  };
  await release(12, vm);
  return { id, vm, release };
}

const { flushAudit } = await import('../audit');
const srv = (await import('../server')).default as { port: number };
await Bun.sleep(1500);
const full = await keyOf(ORG, ['*']), runs = await keyOf(ORG, ['apps:write']), reads = await keyOf(ORG, ['apps:read', 'sandboxes:write']), theirs = await keyOf(OTHER, ['*']);

// A person who is signed in in a browser, as their cookie.
const people: string[] = [];
async function person() {
  const user = `usr_shell${people.length}_${process.pid}`, session = `sess_shell_${randomBytes(12).toString('hex')}`;
  people.push(user);
  await pg`INSERT INTO bauth_user (id, name, email, email_verified, created_at, updated_at) VALUES (${user}, 'A person', ${`${user}@example.test`}, true, now(), now())`;
  await pg`INSERT INTO bauth_member (id, organization_id, user_id, role, created_at) VALUES (${`mem_${user}`}, ${ORG}, ${user}, 'owner', now())`;
  await pg`INSERT INTO bauth_session (id, user_id, token, expires_at, created_at, updated_at, active_organization_id) VALUES (${session}, ${user}, ${session}, now() + interval '1 day', now(), now(), ${ORG})`;
  return { user, session, cookie: `pt.session_token=${encodeURIComponent(`${session}.${createHmac('sha256', process.env.PT_BAUTH_SECRET!).update(session).digest('base64')}`)}` };
}
const { cookie } = await person();

type Seen = { notices: any[]; bytes: string; code: number; ms: number; first: string };
/** Open the shell, do `then` once its prompt is there, and tell what came until it ended or `max` was over. */
const shell = (path: string, as: string | { cookie: string }, then: () => unknown = () => {}, max = 12_000, typed = 'ls\n', got: (ws: WebSocket) => void = () => {}) => new Promise<Seen>((resolve) => {
  const ws = new WebSocket(`ws://127.0.0.1:${srv.port}${path}`, { headers: typeof as === 'string' ? { authorization: `Bearer ${as}` } : as } as any), at = Date.now();
  got(ws);
  const seen: Seen = { notices: [], bytes: '', code: 0, ms: 0, first: '' };
  let did = false;
  const over = (code: number) => { clearTimeout(stop); resolve({ ...seen, code, ms: Date.now() - at }); };
  const stop = setTimeout(() => { ws.close(); over(-2); }, max);
  ws.binaryType = 'arraybuffer';
  ws.onmessage = (e: any) => {
    seen.first ||= typeof e.data === 'string' ? 'notice' : 'bytes';
    if (typeof e.data === 'string') { seen.notices.push(JSON.parse(e.data)); return; }
    seen.bytes += new TextDecoder().decode(new Uint8Array(e.data));
    if (!did && seen.bytes.includes('$ ')) { did = true; ws.send(new TextEncoder().encode(typed)); setTimeout(then, 200); }
  };
  ws.onclose = (e: any) => over(e.code);
  ws.onerror = () => {};
});
/** The answer to the request for one, when it is refused before there is a socket. */
const refused = async (path: string, token: string | null, headers: Record<string, string> = {}) => {
  // One that is not refused is a socket, and answers nothing.
  const r = await fetch(`http://127.0.0.1:${srv.port}${path}`, { signal: AbortSignal.timeout(5_000), headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13', ...headers } }).catch(() => null);
  if (!r) return { status: 101, code: null, state: null };
  const body = await r.json().catch(() => null) as any;
  return { status: r.status, code: body?.code ?? null, state: body?.state ?? null };
};
const say = (label: string, v: unknown) => console.log(`PROBE ${JSON.stringify({ label, v })}`);

const a = await liveApp(), path = `/v1/apps/${a.id}/shell`, lastTunnel = () => tunnels.at(-1)!;
say('ids', { vm: a.vm, deployment: `dpl_${a.id}_12` });
say('exits', await shell(path, runs, () => lastTunnel().end()));
say('tunnel', lastTunnel().vm === a.vm);
say('named', (await shell(`/v1/apps/${a.id}/vms/${a.vm}/shell`, full, () => lastTunnel().end())).notices);
const opened = tunnels.length;
say('refused', {
  reads: await refused(path, reads), theirs: await refused(path, theirs), nobody: await refused(path, 'pt_live_nobody_00000000000000000000000000000000'),
  otherVm: await refused(`/v1/apps/${a.id}/vms/sbx_nowhere/shell`, full), byQuery: await refused(`${path}?vm=${a.vm}`, full),
  // A key that is bound to this one app, where there are such: it may run a command, and has no shell.
  bound: await refused(path, await keyOf(ORG, [`app:${a.id}`])), boundNamed: await refused(`/v1/apps/${a.id}/vms/${a.vm}/shell`, await keyOf(ORG, [`app:${a.id}`])),
  noUpgrade: await refused(path, full, { upgrade: 'h2c' }),
  // The same session is let through by all but the last thing that is asked, and only from a page of ours.
  person: await refused(path, null, { cookie, upgrade: 'h2c' }), preview: await refused(path, null, { cookie, origin: 'null' }),
  // A page beside ours that is neither ours nor a preview: the browser sends the session there, and says where it comes from.
  beside: await refused(path, null, { cookie, origin: 'https://someone.platinum.dev', 'sec-fetch-site': 'same-site' }),
  // And from a browser that does not say it.
  besideOld: await refused(path, null, { cookie, origin: 'https://someone.platinum.dev' }),
  // Nor does a header that signs nobody in let the session through there. A key does, by itself.
  besideJunk: await refused(path, null, { cookie, origin: 'https://someone.platinum.dev', authorization: 'Basic eDp5' }),
  besideKey: await refused(path, full, { cookie, origin: 'https://someone.platinum.dev', upgrade: 'h2c' }),
});
const stopped = await liveApp({ stopped_at: new Date() }), asleep = await liveApp({ sleep_after_minutes: 5 });
await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${asleep.vm}`;
say('notRunning', { stopped: await refused(`/v1/apps/${stopped.id}/shell`, full), asleep: await refused(`/v1/apps/${asleep.id}/shell`, full), asked: await refused(`/v1/apps/${asleep.id}/shell`, full, { upgrade: 'h2c' }) });
say('refusedOpenedNothing', tunnels.length === opened);
say('audit', (await (async () => { await flushAudit(); return pg`SELECT metadata FROM audit_events WHERE org_id = ${ORG} AND action = 'app.shell' AND resource_id = ${a.id} ORDER BY created_at`; })()).map((r) => r.metadata));

// What ends one from our side. The guest's stays as it is: a VM of the release before goes on for a while.
const next = await vmOf();
say('replaced', await shell(path, runs, () => a.release(13, next)));
const b = await liveApp({ sleep_after_minutes: 5 }), c = await liveApp(), d = await liveApp(), e = await liveApp();
const [sleeps, stops, goes, moves] = await Promise.all([
  shell(`/v1/apps/${b.id}/shell`, full, () => pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${b.vm}`.execute()),
  shell(`/v1/apps/${c.id}/shell`, full, () => pg`UPDATE apps SET stopped_at = now() WHERE id = ${c.id}`.execute()),
  shell(`/v1/apps/${d.id}/shell`, full, () => fetch(`http://127.0.0.1:${srv.port}/v1/apps/${d.id}`, { method: 'DELETE', headers: { authorization: `Bearer ${full}` } })),
  shell(`/v1/apps/${e.id}/shell`, full, () => pg`UPDATE apps SET current_sandbox_id = ${next} WHERE id = ${e.id}`.execute()),
]);
say('ends', { sleeps: sleeps.notices.at(-1), stops: stops.notices.at(-1), goes: goes.notices.at(-1), moves: moves.notices.at(-1) });
// The VM of a release that was replaced goes with its shell in it, before we have looked.
const f = await liveApp();
say('cutOff', await shell(`/v1/apps/${f.id}/shell`, full, async () => { await f.release(13, next); lastTunnel().end(); }));
// And one that nothing happens to stays, past more than one look.
const g = await liveApp();
say('stays', await shell(`/v1/apps/${g.id}/shell`, full, () => {}, 11_500));

// Whoever opened it may not any more. Written past the API, which would tell the sign-in's cache.
const access = async (as: string | { cookie: string }, then: () => unknown) => { const r = await shell(`/v1/apps/${g.id}/shell`, as, then); return [r.notices[0]?.type, r.notices.at(-1), r.ms < 8_000]; };
const idOf = (token: string) => `key_${token.split('_')[2]}`;
const gone = await keyOf(ORG, ['apps:write']), late = await keyOf(ORG, ['apps:write']), left = await person(), hers = await keyOf(ORG, ['apps:write'], left.user), out = await person(), banned = await person(), theirKey = await keyOf(ORG, ['apps:write'], banned.user), old = await person();
say('access', Object.fromEntries(await Promise.all(Object.entries({
  revoked: access(gone, () => pg`UPDATE api_keys SET revoked_at = now() WHERE id = ${idOf(gone)}`.execute()),
  expired: access(late, () => pg`UPDATE api_keys SET expires_at = now() WHERE id = ${idOf(late)}`.execute()),
  left: access({ cookie: left.cookie }, () => pg`DELETE FROM bauth_member WHERE user_id = ${left.user}`.execute()),
  keyOfWhoLeft: access(hers, () => {}),
  signedOut: access({ cookie: out.cookie }, () => pg`DELETE FROM bauth_session WHERE id = ${out.session}`.execute()),
  sessionOver: access({ cookie: old.cookie }, () => pg`UPDATE bauth_session SET expires_at = now() WHERE id = ${old.session}`.execute()),
  keyOfBanned: access(theirKey, () => pg`UPDATE bauth_user SET banned = true WHERE id = ${banned.user}`.execute()),
}).map(async ([k, v]) => [k, await v]))));
// An OAuth token that is never renewed: by what stands behind it, and by its own few minutes.
const { mayStillOpen, openerOf } = await import('../apps/shellAccess');
const app2 = await person(), CLIENT = `client_shell_${process.pid}`;
await pg`INSERT INTO bauth_oauth_client ${pg({ id: CLIENT, client_id: CLIENT, redirect_uris: [] as string[] })}`;
const until = (exp: number) => openerOf({ oauth: true, userId: app2.user, apiKeyId: `oauth:${CLIENT}`, orgId: ORG, role: 'org' },
  ['{}', JSON.stringify({ sid: app2.session, azp: CLIENT, iat: 1, exp, scope: 'apps:write' }), 'x'].map((x) => Buffer.from(x).toString('base64url')).join('.'));
const seconds = Math.floor(Date.now() / 1000), o = until(seconds + 600), oauth = [await mayStillOpen(o, ORG), await mayStillOpen(until(seconds - 1), ORG), await mayStillOpen(o, OTHER)];
await pg`UPDATE bauth_oauth_client SET disabled = true WHERE id = ${CLIENT}`;
oauth.push(await mayStillOpen(o, ORG));
await pg`UPDATE bauth_oauth_client SET disabled = false WHERE id = ${CLIENT}`; await pg`DELETE FROM bauth_session WHERE id = ${app2.session}`;
say('oauth', [...oauth, await mayStillOpen(o, ORG)]);
// A look that the database does not answer (it takes no NUL) ends nobody's.
const { SHELL_ENDS, shellClosed, shellCutOff, shellOpened } = await import('../apps/shell');
const heard: string[] = [], ws = { data: { shell: { app: g.id, vm: g.vm, others: 0, deployment: `dpl_${g.id}_12`, release: 12, opener: { by: 'key', key: '\0' } } }, send: (t: string) => heard.push(t), close: () => heard.push('closed') };
shellOpened(ws as any); await Bun.sleep(5_600); shellClosed(ws.data);
say('noAnswer', heard.map((t) => (t === 'closed' ? t : JSON.parse(t).type)));
// `apps` cannot be read until it is let go.
const locked = () => { let free!: () => void; const held = new Promise<void>((r) => { free = r; }); return new Promise<() => void>((ready) => { void pg.begin(async (tx) => { await tx`LOCK TABLE apps IN ACCESS EXCLUSIVE MODE`; ready(free); await held; }); }); };
// But not for long, whether it fails or stays silent.
const usual = { ...SHELL_ENDS }, lastOf = (r: Seen) => [r.notices.at(-1)?.reason ?? null, r.code];
SHELL_ENDS.uncheckedMs = 8_000;
const unheard: string[] = [], ws3 = { data: { shell: { ...ws.data.shell } }, send: (t: string) => unheard.push(JSON.parse(t).reason ?? 'opened'), close: () => unheard.push('closed') };
shellOpened(ws3 as any); await Bun.sleep(11_000); shellClosed(ws3.data);
let unlock = () => {};
const mute = await shell(`/v1/apps/${g.id}/shell`, full, async () => { unlock = await locked(); }, 25_000); unlock();
say('unchecked', [unheard, lastOf(mute)]);
// Nobody types and nothing is shown; something is typed; something is shown; and both, but for too long. All in seconds here.
const every = (then: () => void) => { const t = setInterval(then, 1_500); setTimeout(() => clearInterval(t), 11_000); };
const spell = async (then?: (send: (t: string) => void, show: () => void) => void, max = 12_000) => {
  const at = tunnels.length; let live!: WebSocket;
  const r = shell(`/v1/apps/${g.id}/shell`, full, () => { const t = tunnels[at]!; then?.((x) => live.send(new TextEncoder().encode(x)), t.show); }, max, 'ls\n', (w) => { live = w; });
  return lastOf(await r);
};
Object.assign(SHELL_ENDS, usual, { idleMs: 4_000 });
const spells = [await spell(), await spell((send) => every(() => send('quiet'))), await spell((_, show) => every(show))];
Object.assign(SHELL_ENDS, usual, { wholeMs: 7_000 });
spells.push(await spell((_, show) => every(show)));
Object.assign(SHELL_ENDS, usual);
say('limits', [usual, ...spells]);
// The end of each is on record, once: why, and after how long.
const ended = async (app: string) => { await Bun.sleep(300); await flushAudit(); return pg`SELECT metadata, api_key_id FROM audit_events WHERE org_id = ${ORG} AND action = 'app.shell.ended' AND resource_id = ${app} ORDER BY created_at`; };
const k = await liveApp(), kept = `/v1/apps/${k.id}/shell`;
await shell(kept, full, () => lastTunnel().end()); await shell(kept, full, () => {}, 3_000); await shell(kept, full, () => pg`UPDATE apps SET stopped_at = now() WHERE id = ${k.id}`.execute());
say('ended', (await ended(k.id)).map(({ metadata: m, api_key_id }) => [m.vm === k.vm, m.release, m.reason, m.seconds >= 2, m.seconds <= 8, api_key_id === idOf(full)]));
// The guest has gone, and the database does not answer why: closed as a shell that ended by itself, and not much later.
let free = () => {}, wentAt = 0;
const silent = await shell(`/v1/apps/${g.id}/shell`, full, async () => { free = await locked(); wentAt = Date.now(); lastTunnel().end(); });
say('noReason', [silent.notices.length, silent.code, Date.now() - wentAt < 4_500]); free();
// The guest goes while a look is on its way: both find that the release was replaced.
const r = await liveApp(), both: string[] = [], ws2 = { data: { shell: { app: r.id, vm: r.vm, others: 0, deployment: `dpl_${r.id}_12`, release: 12, opener: { by: 'operator' } } }, send: (t: string) => both.push(JSON.parse(t).type), close: () => both.push('closed') };
await r.release(13, next); shellOpened(ws2 as any); await Bun.sleep(4_500); free = await locked(); await Bun.sleep(1_000);
const cut = shellCutOff(ws2 as any); await Bun.sleep(300); free();
say('atOnce', [await cut, (await Bun.sleep(1_000), both)]);
// What is refused at the very end was no shell, and is not on record as one.
const h = await liveApp(), at = `/v1/apps/${h.id}/shell`, { acquireSandboxHold } = await import('../sandboxHolds'), taken: (() => void)[] = [];
for (;;) { const one = acquireSandboxHold(h.vm, 'terminal', { orgId: ORG, role: 'org' } as any); if (!one.ok) break; taken.push(one.release); }
const full32 = await refused(at, full); taken.forEach((release) => release());
const malformed = await refused(at, full, { 'sec-websocket-key': 'none' }), rows = async () => { await flushAudit(); return Number((await pg`SELECT count(*) AS n FROM audit_events WHERE action = 'app.shell' AND resource_id = ${h.id}`)[0]!.n); };
const none = await rows(); await shell(at, full, () => lastTunnel().end()); await Bun.sleep(300);
say('onRecord', [taken.length, full32.status, malformed.status, none, await rows()]);
// Apps is taken from the organization, and then switched off for everyone.
const without = [await access(full, () => patchOrgOverride(ORG, { set: { apps: false } }, 'app-shell-test')), await refused(`/v1/apps/${g.id}/shell`, full)];
await patchOrgOverride(ORG, { set: { apps: true } }, 'app-shell-test');
say('withoutApps', [...without, await access(full, () => setConfig(K.APPS_ENABLED, false, 'app-shell-test'))]);
await setConfig(K.APPS_ENABLED, true, 'app-shell-test');
// An organization that is suspended: as with a command, no new one, and an open one ends.
say('suspended', [await access(full, () => pg`INSERT INTO org_suspensions (org_id, reason, expires_at) VALUES (${ORG}, 'test', now() + interval '1 hour')`.execute()), await refused(`/v1/apps/${g.id}/shell`, full), await refused(`/v1/apps/${g.id}/%73hell`, full)]);
await pg`DELETE FROM org_suspensions WHERE org_id = ${ORG}`;

await pg`DELETE FROM bauth_oauth_client WHERE id = ${CLIENT}`;
await pg`DELETE FROM api_keys WHERE org_id IN (${ORG}, ${OTHER})`;
await pg`DELETE FROM bauth_user WHERE id = ANY(${people})`;
await pg`DELETE FROM app_deployments WHERE org_id = ${ORG}`;
await pg`DELETE FROM apps WHERE org_id = ${ORG}`;
await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`;
await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`;
await pg`DELETE FROM templates WHERE id = ${TPL}`;
await pg`DELETE FROM hosts WHERE id = ${HOST}`;
await cleanupOrg(pg, ORG); await cleanupOrg(pg, OTHER);
await pg.end();
host.stop(true);
rmSync(dir, { recursive: true, force: true });
process.exit(0);
