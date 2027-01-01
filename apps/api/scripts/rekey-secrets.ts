// Seals stored secrets again while PT_SECRETS_KEY is being replaced. When to run it, and what has to be true before its
// numbers mean anything: docs/env-management.md, "Replace PT_SECRETS_KEY". On a control-plane box, in every region:
//   cd /opt/platinum/apps/api && set -a; . /etc/platinum.env; set +a
//   bun scripts/rekey-secrets.ts --dry-run     only looks and counts
//   bun scripts/rekey-secrets.ts [kind…]       all kinds, or only these
//
// It can be stopped and run again at any time, and a run that finds nothing to do changes nothing. It prints ids and
// counts, never a secret, nor the message of an error, which can quote one. The exit code is 0 when, of what it looked at,
// nothing needed another key than PT_SECRETS_KEY at that moment.
export {};
// First of all, also before anything is imported: what nobody catches is printed with all that is in it.
let say = (_: unknown): string => 'an error before anything was read. Is DATABASE_URL right?';
const stop = (e: unknown): never => { console.error(`STOPPED: ${say(e)}`); process.exit(3); };
process.on('uncaughtException', stop); process.on('unhandledRejection', stop);

async function main(): Promise<number> {
  const { parseSecretKeys, secretsKeyId } = await import('../src/secrets');
  let held: ReturnType<typeof parseSecretKeys>;
  try { held = parseSecretKeys(); } catch (e) { console.error((e as Error).message); return 2; }
  const { SEALED, count, kinds, rekey, told } = await import('../src/rekey/rekey'), all = await kinds();
  say = told;
  const args = process.argv.slice(2), names = args.filter((a) => a !== '--dry-run'), unknown = names.filter((n) => !all.some((k) => k.name === n));
  if (unknown.length) { console.error(`no such kind: ${unknown.join(', ')}. There are: ${all.map((k) => k.name).join(', ')}`); return 2; }
  const asked = all.filter((k) => !names.length || names.includes(k.name)), write = !args.includes('--dry-run') && !!held.previous;
  const page = Number(process.env.REKEY_PAGE) || undefined, how = { say: console.log, page };

  console.log(`PT_SECRETS_KEY is ${secretsKeyId(held)}, ${held.previous ? `PT_SECRETS_PREVIOUS_KEY is ${secretsKeyId({ current: held.previous, previous: null })}` : 'PT_SECRETS_PREVIOUS_KEY is not set: this only looks'}`);
  if (held.previous && !write) console.log('dry run: nothing is changed');
  let undone = 0;
  if (write) for (const k of asked) {
    const n = await rekey(k, how);
    undone += n.failed + n.raced;
    console.log(`${k.name}: ${n.sealed} sealed again${n.raced ? `, ${n.raced} changed meanwhile` : ''}${n.failed ? `, ${n.failed} failed` : ''}`);
  }
  // After all the work, so that what one kind took does not make the count of another old.
  const from = new Date().toISOString();
  let previous = 0, unreadable = 0;
  for (const k of asked) {
    const n = await count(k, how);
    previous += n.previous; unreadable += n.unreadable;
    console.log(`${k.name}: ${n.current} under PT_SECRETS_KEY, ${n.previous} still under the previous key, ${n.unreadable} that neither opens`);
  }
  console.log(`Counted from ${from} to ${new Date().toISOString()} in region ${process.env.PT_REGION || '(PT_REGION is not set)'}. What was written since is not in it. Not looked at:`);
  const here = asked.flatMap((k) => (k.scope === 'regional' ? k.places : []));
  if (here.length) console.log(`  in every other region: ${here.join(', ')}`);
  const seen = new Set(asked.flatMap((k) => k.places));
  for (const [place, what] of Object.entries(SEALED)) if (!seen.has(place)) {
    const k = all.find((x) => x.places.includes(place));
    console.log(`  ${place}: ${what ?? (k ? `run it with ${k.name}` : 'this command cannot do it yet')}`);
  }
  if (unreadable) console.log(`KEEP EVERY OLD KEY: neither key opens ${unreadable}. Is PT_SECRETS_PREVIOUS_KEY the key that was there before?`);
  if (previous || undone) console.log(`KEEP THE PREVIOUS KEY: ${previous} are still under it${write ? `, ${undone} could not be done. Run this again` : ''}`);
  if (!unreadable && !previous && !undone) console.log('Nothing of what was looked at needed the previous key then. Whether it is still needed is for the runbook to say, not for this count');
  return unreadable || previous || undone ? 1 : 0;
}
process.exit(await main().catch(stop));
