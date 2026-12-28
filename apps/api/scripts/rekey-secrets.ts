// Seals stored secrets again while PT_SECRETS_KEY is being replaced. When to run it: docs/env-management.md, "Replace
// PT_SECRETS_KEY". On a control-plane box, in every region:
//   cd /opt/platinum/apps/api && set -a; . /etc/platinum.env; set +a
//   bun scripts/rekey-secrets.ts --dry-run     only looks and counts
//   bun scripts/rekey-secrets.ts [kind…]       all kinds, or only these
//
// It can be stopped and run again at any time, and a run that finds nothing to do changes nothing. The counts are read
// after the work, so they are of what is there. It prints ids and counts, never a secret. The exit code is 0 only when
// nothing that it looked at needs another key than PT_SECRETS_KEY.
import { SEALED, kinds, rekey } from '../src/rekey/rekey';
import { secretsRotating } from '../src/secrets';

const all = await kinds(), args = process.argv.slice(2), names = args.filter((a) => a !== '--dry-run');
const unknown = names.filter((n) => !all.some((k) => k.name === n));
if (unknown.length) { console.error(`no such kind: ${unknown.join(', ')}. There are: ${all.map((k) => k.name).join(', ')}`); process.exit(2); }
const write = !args.includes('--dry-run') && secretsRotating(), asked = all.filter((k) => !names.length || names.includes(k.name));
if (!secretsRotating()) console.log('PT_SECRETS_PREVIOUS_KEY is not set: this only looks whether PT_SECRETS_KEY opens everything');
else if (!write) console.log('dry run: nothing is changed');

let previous = 0, unreadable = 0, undone = 0;
for (const k of asked) {
  const n = await rekey(k, { write, say: console.log, page: Number(process.env.REKEY_PAGE) || undefined });
  previous += n.previous; unreadable += n.unreadable; undone += n.failed + n.raced;
  console.log(`${k.name}: ${n.current} under PT_SECRETS_KEY, ${n.previous} still under the previous key, ${n.unreadable} that neither opens` +
    `${write ? `; ${n.sealed} sealed again now` : ''}${n.raced ? `, ${n.raced} changed meanwhile` : ''}${n.failed ? `, ${n.failed} failed` : ''}`);
}

console.log(`This was region ${process.env.PT_REGION || '(PT_REGION is not set)'}. Not looked at:`);
const here = asked.flatMap((k) => (k.scope === 'regional' ? k.places : []));
if (here.length) console.log(`  in every other region: ${here.join(', ')}`);
const seen = new Set(asked.flatMap((k) => k.places));
for (const [place, what] of Object.entries(SEALED)) if (!seen.has(place)) {
  const k = all.find((x) => x.places.includes(place));
  console.log(`  ${place}: ${what ?? (k ? `run it with ${k.name}` : 'this command cannot do it yet')}`);
}
if (unreadable) console.log(`KEEP EVERY OLD KEY: neither key opens ${unreadable}. Is PT_SECRETS_PREVIOUS_KEY the key that was there before?`);
if (previous || undone) console.log(`KEEP THE PREVIOUS KEY: ${previous} are still under it${write ? `, ${undone} could not be done. Run this again` : ''}`);
if (!unreadable && !previous && !undone) console.log('Nothing that was looked at needs the previous key. It may go only when that is true of all of the above too');
process.exit(unreadable || previous || undone ? 1 : 0);
