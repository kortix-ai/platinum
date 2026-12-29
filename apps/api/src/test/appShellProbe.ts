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
const tunnels: { vm: string; end(): void }[] = [];
const host = Bun.listen<{ head: string; up: boolean }>({
  hostname: '127.0.0.1', port: 0, tls: { cert: readFileSync(join(dir, 'host.crt')), key: readFileSync(join(dir, 'host.key')) },
  socket: {
    open(s) { s.data = { head: '', up: false }; },
    data(s, chunk) {
      const text = new TextDecoder().decode(chunk);
      if (s.data.up) { s.write(`<${text}>`); return; }
      s.data.head += text;
      if (!s.data.head.includes('\r\n\r\n')) return;
      s.data.up = true;
      tunnels.push({ vm: /vsock-rpc-pty\/(\S+)/.exec(s.data.head)?.[1] ?? '', end: () => s.end() });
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
const keyOf = async (org: string, scopes: string[]) => {
  const pub = `sh${randomBytes(5).toString('hex')}`, token = `pt_live_${pub}_${randomBytes(16).toString('hex')}`;
  await pg`INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name) VALUES (${`key_${pub}`}, ${org}, ${`pt_live_${pub}`}, ${createHash('sha256').update(token).digest('hex')}, ${pg.json(scopes)}, 'app shell test')`;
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

const srv = (await import('../server')).default as { port: number };
await Bun.sleep(1500);
const full = await keyOf(ORG, ['*']), runs = await keyOf(ORG, ['apps:write']), reads = await keyOf(ORG, ['apps:read', 'sandboxes:write']), theirs = await keyOf(OTHER, ['*']);

// A person who is signed in in a browser, as their cookie.
const USER = `usr_shell_${process.pid}`, SESSION = `sess_shell_${randomBytes(12).toString('hex')}`;
await pg`INSERT INTO bauth_user (id, name, email, email_verified, created_at, updated_at) VALUES (${USER}, 'A person', ${`${USER}@example.test`}, true, now(), now())`;
await pg`INSERT INTO bauth_member (id, organization_id, user_id, role, created_at) VALUES (${`mem_${USER}`}, ${ORG}, ${USER}, 'owner', now())`;
await pg`INSERT INTO bauth_session (id, user_id, token, expires_at, created_at, updated_at, active_organization_id) VALUES (${SESSION}, ${USER}, ${SESSION}, now() + interval '1 day', now(), now(), ${ORG})`;
const cookie = `pt.session_token=${encodeURIComponent(`${SESSION}.${createHmac('sha256', process.env.PT_BAUTH_SECRET!).update(SESSION).digest('base64')}`)}`;

type Seen = { notices: any[]; bytes: string; code: number; ms: number; first: string };
/** Open the shell, do `then` once its prompt is there, and tell what came until it ended or `max` was over. */
const shell = (path: string, token: string, then: () => unknown = () => {}, max = 12_000, typed = 'ls\n') => new Promise<Seen>((resolve) => {
  const ws = new WebSocket(`ws://127.0.0.1:${srv.port}${path}`, { headers: { authorization: `Bearer ${token}` } } as any), at = Date.now();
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
  const r = await fetch(`http://127.0.0.1:${srv.port}${path}`, { headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13', ...headers } });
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
  noUpgrade: await refused(path, full, { upgrade: 'h2c' }),
  // The same session is let through by all but the last thing that is asked, and only from a page of ours.
  person: await refused(path, null, { cookie, upgrade: 'h2c' }), preview: await refused(path, null, { cookie, origin: 'null' }),
});
const stopped = await liveApp({ stopped_at: new Date() }), asleep = await liveApp({ sleep_after_minutes: 5 });
await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${asleep.vm}`;
say('notRunning', { stopped: await refused(`/v1/apps/${stopped.id}/shell`, full), asleep: await refused(`/v1/apps/${asleep.id}/shell`, full), asked: await refused(`/v1/apps/${asleep.id}/shell`, full, { upgrade: 'h2c' }) });
say('refusedOpenedNothing', tunnels.length === opened);
say('audit', (await (async () => { const { flushAudit } = await import('../audit'); await flushAudit(); return pg`SELECT metadata FROM audit_events WHERE org_id = ${ORG} AND action = 'app.shell' AND resource_id = ${a.id} ORDER BY created_at`; })()).map((r) => r.metadata));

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

await pg`DELETE FROM bauth_user WHERE id = ${USER}`;
await pg`DELETE FROM api_keys WHERE org_id IN (${ORG}, ${OTHER})`;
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
