import { expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ulid } from 'ulid';
import { dbTest, intPg } from './test/integration';
import { makeOrg, makeHost, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { setConfig, K } from './config';

// A loopback rig running the real proxy and real Postgres, not mocked db calls.
// Kill the serving process BEFORE its sampler runs, then settle from a new one.
dbTest('HTTP responses survive process death as exactly-once wallet charges after restart', async () => {
  const pg = intPg();
  const dir = mkdtempSync(join(tmpdir(), 'request-crash-rig-'));
  const edge = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('guest-ok') });
  const org = await makeOrg(pg);
  const host = await makeHost(pg, { state: 'ready' });
  const template = await makeTemplate(pg);
  const sandbox = await makeSandbox(pg, { orgId: org, hostId: host, templateId: template }, { state: 'running', id: `sbx_${ulid()}` });
  await pg`UPDATE hosts SET public_ip = '127.0.0.1' WHERE id = ${host}`;
  await setConfig(K.BILLING_WRITE_MODE, 'dual', 'request-crash-rig');
  await setConfig(K.REQUESTS_PRICE, 7, 'request-crash-rig');
  await setConfig(K.BILLING_ENFORCED, true, 'request-crash-rig');
  await setConfig(K.ENFORCE_ORG_ALLOWLIST, [org], 'request-crash-rig');
  const env = { ...process.env, PT_EDGE_PORT: String(edge.port), PT_SBX_DOMAIN: 'rig.example',
    PT_REQUEST_METER_PATH: join(dir, 'request.sqlite') };
  let child: ReturnType<typeof Bun.spawn> | undefined;
  try {
    child = Bun.spawn([process.execPath, '-e', `
      import {loadConfig} from './src/config';
      import {proxySandboxRequest} from './src/sandboxProxy';
      await loadConfig();
      const server = Bun.serve({hostname:'127.0.0.1',port:0,fetch: req => proxySandboxRequest(req)});
      console.log('RIG_PORT=' + server.port);
    `], { cwd: join(import.meta.dir, '..'), env, stdout: 'pipe', stderr: 'pipe' });
    const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
    let output = '', port = 0;
    while (!port) {
      const next = await reader.read();
      if (next.done) throw new Error('rig exited before listening: ' + output);
      output += new TextDecoder().decode(next.value);
      port = Number(output.match(/RIG_PORT=(\d+)/)?.[1] ?? 0);
    }
    for (let i = 0; i < 5; i++) {
      const response = await fetch(`http://127.0.0.1:${port}/`, { headers: { host: `8080-${sandbox.slice(4)}.rig.example` } });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('guest-ok');
    }
    child.kill('SIGKILL');
    await child.exited;
    expect((await pg`SELECT * FROM credit_ledger WHERE org_id = ${org}`).length).toBe(0);
    for (let attempt = 0; attempt < 2; attempt++) {
      const recovery = Bun.spawn([process.execPath, '-e', `
        import {loadConfig} from './src/config';
        import {flushRequestUsage} from './src/requestMeter';
        await loadConfig(); await flushRequestUsage(); process.exit(0);
      `], { cwd: join(import.meta.dir, '..'), env, stdout: 'pipe', stderr: 'pipe' });
      expect(await recovery.exited).toBe(0);
    }
    const [account] = await pg`SELECT balance_micros FROM credit_accounts WHERE org_id = ${org}`;
    expect(Number(account.balance_micros)).toBe(-35);
    const events = await pg`SELECT quantity FROM billing_events WHERE org_id = ${org}`;
    expect(events.map(r => Number(r.quantity))).toEqual([5]);
    expect((await pg`SELECT id FROM credit_ledger WHERE org_id = ${org}`).length).toBe(1);
  } finally {
    child?.kill();
    if (child) await child.exited;
    edge.stop(true);
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${sandbox}`;
    await pg`DELETE FROM sandboxes WHERE id = ${sandbox}`;
    await pg`DELETE FROM hosts WHERE id = ${host}`;
    await pg`DELETE FROM templates WHERE id = ${template}`;
    await cleanupOrg(pg, org);
    await setConfig(K.BILLING_WRITE_MODE, 'events', 'request-crash-rig');
    await setConfig(K.REQUESTS_PRICE, 0, 'request-crash-rig');
    await setConfig(K.BILLING_ENFORCED, false, 'request-crash-rig');
    await setConfig(K.ENFORCE_ORG_ALLOWLIST, [], 'request-crash-rig');
    await pg.end();
    rmSync(dir, { recursive: true, force: true });
  }
});
