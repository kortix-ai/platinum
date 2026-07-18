// Real @daytona/sdk conformance driver. Run via run.sh (which installs the SDK
// and points DAYTONA_API_URL/DAYTONA_API_KEY at a live Platinum CP).
//
// Exits non-zero on the first FULL-row mismatch. PARTIAL/GAP rows assert the
// documented degraded behavior. Node ESM.

import { Daytona } from '@daytona/sdk';

const results = [];
const record = (op, ok, detail = '') => { results.push({ op, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${op}${detail ? '  — ' + detail : ''}`); };

const daytona = new Daytona();   // reads DAYTONA_API_KEY / DAYTONA_API_URL

let sandbox;
try {
  sandbox = await daytona.create({ snapshot: process.env.PT_TEMPLATE ?? 'pt-base' });
  record('daytona.create', !!sandbox?.id, `id=${sandbox?.id}`);

  const got = await daytona.get(sandbox.id);
  record('daytona.get', got?.id === sandbox.id);

  const exec = await sandbox.process.executeCommand('echo hi');
  record('process.executeCommand', exec.exitCode === 0 && String(exec.result).trim() === 'hi', `exit=${exec.exitCode} out=${JSON.stringify(exec.result)}`);

  const code = await sandbox.process.codeRun('print(2 + 2)');
  record('process.codeRun (text)', String(code.result).includes('4'));
  // PARTIAL: charts are documented GAP → expect empty.
  record('process.codeRun charts == [] (documented GAP)', Array.isArray(code.artifacts?.charts) && code.artifacts.charts.length === 0);

  await sandbox.fs.createFolder('/tmp/ct', '755').catch(() => {});
  await sandbox.fs.uploadFile(Buffer.from('data'), '/tmp/ct/x.txt');
  const dl = await sandbox.fs.downloadFile('/tmp/ct/x.txt');
  record('fs round-trip', Buffer.from(dl).toString() === 'data');

  const link = await sandbox.getPreviewLink(3000);
  record('getPreviewLink', !!link?.url && link?.token !== undefined);

  await sandbox.setAutostopInterval(15);
  record('setAutostopInterval', true);
} catch (e) {
  record('driver', false, e?.message ?? String(e));
} finally {
  if (sandbox) await daytona.delete(sandbox).catch(() => {});
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
