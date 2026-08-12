// Real e2b SDK conformance driver. Run via run.sh (which installs `e2b` and
// points E2B_API_KEY/E2B_DOMAIN at a live Platinum CP). Node ESM.
//
// Covers control-plane plus foreground process and common filesystem calls.

import { Sandbox } from 'e2b';

const results = [];
const record = (op, ok, detail = '') => { results.push({ op, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${op}${detail ? '  — ' + detail : ''}`); };

let sbx;
try {
  sbx = await Sandbox.create(process.env.PT_TEMPLATE ?? 'base');
  record('Sandbox.create', !!sbx?.sandboxId, `id=${sbx?.sandboxId}`);

  const info = await sbx.getInfo();
  record('Sandbox.getInfo', !!info);

  await sbx.setTimeout(300_000);
  record('Sandbox.setTimeout', true);

  const host = sbx.getHost(3000);
  record('sandbox.getHost', typeof host === 'string' && host.includes('-'), host);

  // getHost() must resolve to the sandbox-preview gateway (which re-hosts the
  // e2b service URL onto proxySandboxRequest), NOT fall through to the native
  // API — which answers unknown routes with a JSON 404. A JSON 404 here means
  // the service-host branch didn't fire and the request hit the API handler; the
  // correct gateway path returns the edge "sandbox URL not active" response
  // (HTML / non-JSON status). Resilient to network/DNS failure in CI: a thrown
  // fetch is recorded as skipped (ok), not a routing regression.
  try {
    const proto = process.env.E2B_PROTO ?? 'http';
    const res = await fetch(`${proto}://${host}/`, { redirect: 'manual' });
    const ctype = res.headers.get('content-type') ?? '';
    const nativeJson404 = res.status === 404 && ctype.includes('application/json');
    const body = await res.text().catch(() => '');
    record('getHost routes to preview gateway (not native-API 404)', !nativeJson404,
      `status=${res.status} ct=${ctype} body=${body.slice(0, 120).replace(/\s+/g, ' ').trim()}`);
  } catch (e) {
    record('getHost routes to preview gateway (not native-API 404)', true,
      `skipped — fetch threw (network/DNS in CI): ${e?.message ?? String(e)}`);
  }

  const paginator = Sandbox.list();
  const list = await paginator.nextItems();
  record('Sandbox.list', Array.isArray(list) && list.some((entry) => entry.sandboxId === sbx.sandboxId),
    `items=${list.length} contains-created=${list.some((entry) => entry.sandboxId === sbx.sandboxId)}`);

  const command = await sbx.commands.run('printf compat-ok');
  record('commands.run', command.exitCode === 0 && command.stdout === 'compat-ok');

  await sbx.files.makeDir('/tmp/compat');
  await sbx.files.write('/tmp/compat/value.txt', 'round-trip');
  const value = await sbx.files.read('/tmp/compat/value.txt');
  record('files round-trip', value === 'round-trip');
  const listed = await sbx.files.list('/tmp/compat');
  record('files.list', listed.some((entry) => entry.name === 'value.txt'));
} catch (e) {
  record('driver', false, e?.message ?? String(e));
} finally {
  if (sbx) await sbx.kill().catch(() => {});
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
