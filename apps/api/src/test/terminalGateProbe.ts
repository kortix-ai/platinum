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
    setTimeout(() => done({ code: -2, reason: 'timeout', shell: false }), 15000);
  });
  console.log(`PROBE ${JSON.stringify({ label, ...out })}`);
}

await probe(CELL, 'cell');
await probe(VM, 'microvm');

await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (${CELL}, ${VM})`;
await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`;
await pg`DELETE FROM templates WHERE id = ${TPL}`;
await pg`DELETE FROM hosts WHERE id = ${HOST}`;
await cleanupOrg(pg, ORG);
await pg.end();
process.exit(0);
