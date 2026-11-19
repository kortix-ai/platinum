// Throwaway volumes for the shared-volumes e2e (docs/internal/shared-volumes.md
// §17): `setup <localdir>` creates e2e-shvol-<hex>, uploads the tree and
// prints the volume name; `delete <name>` deletes it (only e2e-* names).
// The key is read in-process from ~/.config/platinum/credentials (PT_PROFILE,
// default "default") and never printed. PT_API_URL picks the lane.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { Platinum } from '../../packages/sdk-ts/src/index';

function key(): string {
  if (process.env.PT_TOKEN) return process.env.PT_TOKEN;
  const prof = process.env.PT_PROFILE ?? 'default';
  for (const line of readFileSync(`${homedir()}/.config/platinum/credentials`, 'utf8').split('\n')) {
    const i = line.indexOf('=');
    if (i > 0 && line.slice(0, i).trim() === prof) return line.slice(i + 1).trim();
  }
  throw new Error(`no credentials profile ${prof}`);
}

const pt = new Platinum({ token: key(), apiUrl: process.env.PT_API_URL ?? 'https://api.platinum.dev', timeoutMs: 600_000 });
const [cmd, arg] = process.argv.slice(2);
if (cmd === 'setup') {
  const name = `e2e-shvol-${randomBytes(4).toString('hex')}`;
  const vol = await pt.volumes.create(name);
  const t0 = Date.now();
  const r: any = await vol.files.upload((up) => { up.dir(arg, '/'); }, { overwrite: true });
  console.error(`uploaded ${r.files} files (${r.uploaded_bytes} bytes) in ${((Date.now() - t0) / 1000).toFixed(1)}s, commit ${r.commit_id}`);
  console.log(name);
} else if (cmd === 'delete') {
  if (!arg?.startsWith('e2e-')) throw new Error('refusing to delete a volume not named e2e-*');
  await pt.volumes.delete(arg, { missingOk: true });
  console.error(`deleted ${arg}`);
} else {
  console.error('usage: bun verify/shvol/vol.ts setup <dir> | delete <e2e-name>');
  process.exit(2);
}
