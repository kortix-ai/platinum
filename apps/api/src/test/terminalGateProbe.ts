// Child process for terminalGate.int.test.ts.
//
// Boots the REAL server (importing server.ts runs Bun.serve and every startup
// loop) and drives a REAL WebSocket upgrade at it. Lives in a child process for
// two reasons: importing server.ts starts background work that would outlive a
// test process, and the terminal upgrade can only be exercised by a genuine
// client — Hono's app.request() cannot reach it, which is the entire reason the
// bypass this guards against existed.
//
// Prints one JSON line per probe; the parent asserts on them.
import postgres from 'postgres';

process.env.PORT = '0'; // let the kernel pick — CI runs suites concurrently
const pg = postgres(process.env.DATABASE_URL!, { max: 4 });
const { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } = await import('./factories');

const ORG = await makeOrg(pg);
const TPL = await makeTemplate(pg);
const HOST = await makeHost(pg, { state: 'ready' });
const CELL = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'running' });
const VM = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'running' });
// internal_ip is what the tunnel dials. Setting it means a sandbox that gets
// PAST the gate really does try to reach a guest, so "refused by the gate" and
// "failed at the guest" stay distinguishable.
await pg`UPDATE sandboxes SET runtime='cell',    internal_ip='10.42.9.9' WHERE id=${CELL}`;
await pg`UPDATE sandboxes SET runtime='microvm', internal_ip='10.42.9.9' WHERE id=${VM}`;
const STOPPED = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'stopped' });
// The fixture host has no agent, so the server's own background loops may mark
// these "running" rows dead mid-run. /terminal now checks the state BEFORE the
// upgrade, so re-assert it right before any probe that is about the gates.
const keepRunning = () => pg`UPDATE sandboxes SET state='running' WHERE id IN (${CELL}, ${VM})`;

// Credentials for the guards that exist ONLY because this path skips Hono.
// Each is a real api_keys row: prefix is the public half, hash is sha256 of the
// whole token, exactly as authenticate() recomputes it on every request.
const sha256Hex = async (v: string) =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(v)))]
    .map((b) => b.toString(16).padStart(2, '0')).join('');

async function mintKey(orgId: string, scopes: string[], tag: string): Promise<string> {
  const pub = `tg${tag}${Math.random().toString(36).slice(2, 10)}`;
  const token = `pt_live_${pub}_${Math.random().toString(36).slice(2, 18)}`;
  await pg`INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name)
           VALUES (${'key_' + pub}, ${orgId}, ${'pt_live_' + pub}, ${await sha256Hex(token)},
                   ${pg.json(scopes)}, ${tag})`;
  return token;
}

const OTHER_ORG = await makeOrg(pg);
const K = {
  host:      await mintKey(ORG, ['host:*'], 'host'),
  readOnly:  await mintKey(ORG, ['sandboxes:read'], 'ro'),
  otherSbx:  await mintKey(ORG, [`sandbox:${CELL}`], 'objsc'),
  writeOk:   await mintKey(ORG, ['sandboxes:write'], 'rw'),
  otherOrg:  await mintKey(OTHER_ORG, ['sandboxes:write'], 'xorg'),
};

const srv = (await import('../server')).default as { port: number };
await Bun.sleep(1500);

async function probe(id: string, label: string) {
  const tok = process.env.ADMIN_TOKEN!;
  const url = `ws://127.0.0.1:${srv.port}/v1/sandboxes/${id}/terminal?token=${encodeURIComponent(tok)}`;
  const out = await new Promise<{ code: number; reason: string; shell: boolean }>((resolve) => {
    const ws = new WebSocket(url);
    let buf = ''; const dec = new TextDecoder();
    let settled = false;
    const done = (v: { code: number; reason: string; shell: boolean }) => {
      if (settled) return; settled = true; try { ws.close(); } catch {} resolve(v);
    };
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => setTimeout(() => { try { ws.send('echo PTYPROOF_$((6*7))\n'); } catch {} }, 300);
    ws.onmessage = (e: any) => {
      buf += typeof e.data === 'string' ? e.data : dec.decode(new Uint8Array(e.data));
      if (buf.includes('PTYPROOF_42')) done({ code: -1, reason: 'shell ran', shell: true });
    };
    ws.onclose = (e: any) => done({ code: e.code, reason: e.reason ?? '', shell: false });
    ws.onerror = () => {};
    setTimeout(() => done({ code: -2, reason: 'timeout', shell: false }), 6000);
  });
  console.log(`PROBE ${JSON.stringify({ label, ...out })}`);
}

await keepRunning();
await probe(CELL, 'cell-ws');
await keepRunning();
await probe(VM, 'microvm');

// The three guards that refuse BEFORE the upgrade: their answer is an HTTP
// status, so drive them with a real upgrade request and read it directly.
async function httpProbe(token: string, id: string, label: string, upgrade = true) {
  await keepRunning();
  const res = await fetch(`http://127.0.0.1:${srv.port}/v1/sandboxes/${id}/terminal`, {
    signal: AbortSignal.timeout(8000),
    headers: {
      authorization: `Bearer ${token}`,
      ...(upgrade ? {
        connection: 'Upgrade', upgrade: 'websocket',
        'sec-websocket-version': '13', 'sec-websocket-key': btoa('0123456789abcdef'),
      } : {}),
    },
  });
  // On 101 the socket is switching protocols: reading the body waits for an
  // upstream that will never answer, which cost ~60s of CI wall-clock. The
  // status IS the result for that case.
  const body = res.status === 101 ? '' : (await res.text()).slice(0, 200);
  console.log(`PROBE ${JSON.stringify({ label, code: res.status, reason: body, shell: false })}`);
}

await httpProbe(K.host, VM, 'host-credential');
await httpProbe(K.readOnly, VM, 'read-only-scope');
await httpProbe(K.otherSbx, VM, 'object-confined');
await httpProbe(K.writeOk, VM, 'write-scope-allowed');

// Ownership, runtime and state are refused before the upgrade too, so they
// answer with an HTTP status as well — never a 101 and a close frame.
await httpProbe(K.writeOk, CELL, 'cell');
await httpProbe(K.otherOrg, VM, 'cross-org');
await httpProbe(K.writeOk, 'sbx_00000000000000000000000000', 'unknown-sandbox');
await httpProbe(K.writeOk, STOPPED, 'stopped');
await httpProbe(K.writeOk, VM, 'no-upgrade-header', false);

await pg`DELETE FROM api_keys WHERE org_id IN (${ORG}, ${OTHER_ORG})`;
await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (${CELL}, ${VM}, ${STOPPED})`;
await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`;
await pg`DELETE FROM templates WHERE id = ${TPL}`;
await pg`DELETE FROM hosts WHERE id = ${HOST}`;
await cleanupOrg(pg, ORG);
await cleanupOrg(pg, OTHER_ORG);
await pg.end();
process.exit(0);
