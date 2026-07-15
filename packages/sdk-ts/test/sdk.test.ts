// SDK e2e smoke test against a LIVE control plane + data plane.
//
// Opt-in: set PT_E2E=1 (plus PT_API_URL / PT_TOKEN) or the whole file skips —
// a bare `bun test` must pass offline (unit coverage lives in unit.test.ts).
//
//   PT_E2E=1 PT_API_URL=http://localhost:3002 PT_TOKEN=pt_live_… bun test test/sdk.test.ts
//
// PT_TEMPLATE must name a template that exists on the target (default pt-base;
// note prod runs different templates with higher cpu/ram minimums — set
// PT_TEMPLATE / PT_CPU / PT_RAM_MB accordingly).
import { describe, test, expect } from 'bun:test';
import { Platinum } from '../src/index.js';

const enabled = !!process.env.PT_E2E;
const apiUrl = process.env.PT_API_URL ?? 'http://127.0.0.1:3000';
const token  = process.env.PT_TOKEN ?? '';
const tpl    = process.env.PT_TEMPLATE ?? 'pt-base';
const ramMb  = Number(process.env.PT_RAM_MB ?? 768);
const cpu    = Number(process.env.PT_CPU ?? 1);
// Images may already serve something on 8000 (e.g. an in-image daemon) —
// keep the test's throwaway server off the common ports.
const port   = Number(process.env.PT_PORT ?? 8023);

describe.skipIf(!enabled)('Platinum SDK e2e', () => {
  const dn = enabled ? new Platinum({ apiUrl, token }) : (null as unknown as Platinum);

  test('health', async () => {
    const r = await dn.health.check();
    expect(r.status).toBe('ok');
  });

  test('sandbox lifecycle: create → running → exec → expose → delete', async () => {
    const sbx = await dn.sandboxes.create({ template: tpl, cpu, ram_mb: ramMb, name: `sdk-e2e-${Date.now()}` });
    expect(sbx.id).toMatch(/^sbx_/);
    try {
      const state = await sbx.waitRunning({ timeoutMs: 30_000 });
      expect(state.state).toBe('running');
      expect(state.internalIp).toBeTruthy();

      const r = await sbx.exec(['uname', '-a']);
      expect(r.stdout).toContain('Linux');
      expect(r.exit_code).toBe(0);

      const r2 = await sbx.sh('echo aec-sdk-marker; cat /etc/os-release | head -1');
      expect(r2.stdout).toContain('aec-sdk-marker');

      // Serve a marker with whatever the image has: python3 on real distros,
      // an nc loop on minimal templates without Python/httpd.
      await sbx.sh(`if command -v python3 >/dev/null; then mkdir -p /srv/sdkt && echo via-sdk > /srv/sdkt/index.html && cd /srv/sdkt && (setsid python3 -m http.server ${port} >/tmp/srv.log 2>&1 &); else (setsid sh -c 'while true; do printf "HTTP/1.1 200 OK\\r\\nContent-Length: 8\\r\\n\\r\\nvia-sdk\\n" | nc -l -p ${port}; done' >/tmp/srv.log 2>&1 &); fi; sleep 1.5`);
      const exp = await sbx.expose(port);
      expect(exp.url).toContain('-' + sbx.id.replace(/^sbx_/, '').toLowerCase() + '.');

      // Edge + guest server can need a beat — retry the fetch a few times.
      let body = '';
      for (let i = 0; i < 5 && !body.includes('via-sdk'); i++) {
        if (i) await new Promise((r) => setTimeout(r, 1000));
        body = await fetch(exp.url).then((res) => res.text()).catch(() => '');
      }
      expect(body).toContain('via-sdk');

      // files.list must return a real array (regression guard: it used to leak
      // the raw { ok, entries } envelope, so `.map` broke for every caller).
      await sbx.files.write('/tmp/sdk-list.txt', 'x');
      const entries = await sbx.files.list('/tmp');
      expect(Array.isArray(entries)).toBe(true);
      expect(entries.some((e) => e.name === 'sdk-list.txt')).toBe(true);
    } finally {
      // Never leak the sandbox, whatever failed above.
      await sbx.delete().catch(() => {});
    }
  }, 60_000);
});
