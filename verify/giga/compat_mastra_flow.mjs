// The flow behind compat.mastra_provider (checks_compat_mastra.py). It runs under node from the directory where the
// PUBLISHED @platinum-dev/mastra and @mastra/core are installed (GIGA_MASTRA_DIR), so it tests what a Mastra user
// installs from npm against this control plane.
// Input (environment): GIGA_API, GIGA_KEY, GIGA_TEMPLATE, GIGA_SHAPE (JSON [cpu, ram_mb, disk_gb]), GIGA_RUN.
// Output (stdout): `CREATED <sandbox id>` as soon as the sandbox exists, then one `RESULT <json>` line.
import { Workspace } from '@mastra/core/workspace';
import { PlatinumSandbox } from '@platinum-dev/mastra';

const [cpu, ramMb, diskGb] = JSON.parse(process.env.GIGA_SHAPE);
const run = process.env.GIGA_RUN;
const sandbox = new PlatinumSandbox({
  apiUrl: process.env.GIGA_API,
  apiKey: process.env.GIGA_KEY,
  template: process.env.GIGA_TEMPLATE,
  cpu, ramMb, diskGb,
  id: `giga-${run.slice(-6)}`,
  env: { GIGA_FLOW: 'mastra' },
  metadata: { giga_run: run },
  autoStopMinutes: 15,
});
const ms = (t) => Math.round(performance.now() - t);
const out = {};
let t = performance.now();
await sandbox._start();
out.start_ms = ms(t);
console.log('CREATED', sandbox.sandboxId);

t = performance.now();
const ex = await sandbox.executeCommand('echo "hello $GIGA_FLOW $X"; exit 3', [], { timeout: 30_000, env: { X: 'x1' } });
out.execute_ms = ms(t);
out.execute = { exitCode: ex.exitCode, stdout: ex.stdout };

const to = await sandbox.executeCommand('echo before; sleep 20; echo after', [], { timeout: 1_500 });
out.timeout = { exitCode: to.exitCode, timedOut: !!to.timedOut, stdout: to.stdout };

const chunks = [];
const mg = await sandbox.executeCommand('for i in 1 2 3; do echo tick $i; sleep 0.3; done; exit 4', [],
  { timeout: 120_000, onStdout: (d) => chunks.push(d) });
out.managed = { exitCode: mg.exitCode, stdout: mg.stdout, chunks: chunks.length };

const workspace = new Workspace({ id: `giga-ws-${run.slice(-6)}`, name: 'giga', sandbox, filesystem: sandbox.filesystem });
await sandbox.filesystem.writeFile('giga/a.txt', 'giga-mastra\n');
const read = await sandbox.filesystem.readFile('giga/a.txt', { encoding: 'utf-8' });
const listing = (await sandbox.filesystem.readdir('giga')).map((e) => e.name);
const viaShell = await sandbox.executeCommand('cat giga/a.txt', [], { timeout: 30_000 });
out.files = { content: String(read), listing, via_shell: viaShell.stdout, workspace: !!workspace };

await sandbox._destroy();
out.destroyed = true;
console.log('RESULT', JSON.stringify(out));
