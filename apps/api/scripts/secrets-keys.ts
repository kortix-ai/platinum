// Which PT_SECRETS_KEY each process on this box writes with, told by a fingerprint: 16 hex digits of a hash (secrets.ts
// secretsKeyId), which does not help to find the key. For replacing it: docs/env-management.md, "Replace PT_SECRETS_KEY".
// A process has the key that it was started with, so the file says nothing about one that runs since before. As root:
//   cd /opt/platinum/apps/api && set -a; . /etc/platinum.env; set +a; bun scripts/secrets-keys.ts
// The exit code is 0 only when all could be looked at and have the keys that this one was given.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { parseSecretKeys, secretsKeyId } from '../src/secrets';

function keysOf(env: Record<string, string | undefined>): string {
  try {
    const k = parseSecretKeys(env);
    return `writes with ${secretsKeyId(k)}, ${k.previous ? `reads ${secretsKeyId({ current: k.previous, previous: null })} too` : 'reads no other'}`;
  } catch { return 'has no key that can be used'; }
}
const mine = keysOf(process.env);
console.log(`given to this one: ${mine}`);
let other = 0, shut = 0, seen = 0;
for (const pid of readdirSync('/proc').filter((p) => /^\d+$/.test(p) && Number(p) !== process.pid)) {
  try {
    const env = Object.fromEntries(readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
    if (!env.PT_SECRETS_KEY) continue;
    const unit = readFileSync(`/proc/${pid}/cgroup`, 'utf8').trim().split('/').pop(), its = keysOf(env);
    seen++; if (its !== mine) other++;
    console.log(`${its === mine ? 'same ' : 'OTHER'} ${pid} ${unit || '-'}, since ${statSync(`/proc/${pid}`).mtime.toISOString()}: ${its}`);
  } catch (e: any) { if (e?.code === 'EACCES' || e?.code === 'EPERM') shut++; /* else it has ended */ }
}
console.log(`${seen} processes have a PT_SECRETS_KEY, ${other} of them other keys than this one${shut ? `. ${shut} COULD NOT BE LOOKED AT: run this as root` : ''}`);
process.exit(other || shut ? 1 : 0);
