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

  const list = await Sandbox.list();
  record('Sandbox.list', Array.isArray(list));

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
