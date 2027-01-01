import { expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { parseSecretKeys, secretsKeyId } from '../src/secrets';

// /proc is Linux's. The boxes this is for are, and so is CI.
test.skipIf(process.platform !== 'linux')('each process is told by the key it was started with, also when that is not the one of the file any more', async () => {
  const [a, b] = [randomBytes(32).toString('hex'), randomBytes(32).toString('hex')], fp = (k: string) => secretsKeyId(parseSecretKeys({ PT_SECRETS_KEY: k }));
  const swapped = { PT_SECRETS_KEY: b, PT_SECRETS_PREVIOUS_KEY: a }, before = { PT_SECRETS_KEY: a, PT_SECRETS_PREVIOUS_KEY: b };
  const run = (env: Record<string, string>) => Bun.spawn(['sleep', '30'], { env: { PATH: process.env.PATH!, ...env } });
  const kids = [run(swapped), run(before), run({ PT_SECRETS_KEY: 'short' }), run({}), run({ PT_SECRETS_KEY: b, PT_SECRETS_PREVIOUS_KEY: '' })];
  try {
    const c = Bun.spawnSync([process.execPath, `${import.meta.dir}/secrets-keys.ts`], { env: { PATH: process.env.PATH!, ...swapped } }), out = c.stdout.toString();
    const of = (i: number) => out.split('\n').find((l) => l.split(' ').includes(`${kids[i]!.pid}`))?.replace(/^(\w+) .*Z: /, '$1: ');
    expect([0, 1, 2, 3, 4].map(of)).toEqual([`same: writes with ${fp(b)}, reads ${fp(a)} too`, `OTHER: writes with ${fp(a)}, reads ${fp(b)} too`, 'OTHER: has no key that can be used', undefined, `OTHER: writes with ${fp(b)}, reads no other`]);
    expect([c.exitCode, out.includes(a), out.includes(b)]).toEqual([1, false, false]);
  } finally { for (const k of kids) k.kill(); }
});

test('it is content only with a key of its own, a process that has the same, and none that it could not look at', () => {
  const key = { PT_SECRETS_KEY: randomBytes(32).toString('hex') }, unit = 'platinum-control-plane@blue.service';
  const ends = (env: Record<string, string>, processes: (proc: string) => void) => {
    const proc = mkdtempSync(`${tmpdir()}/secrets-keys-`);
    try {
      processes(proc);
      const c = Bun.spawnSync([process.execPath, `${import.meta.dir}/secrets-keys.ts`], { env: { PATH: process.env.PATH!, SECRETS_KEYS_PROC: proc, ...env } }), out = c.stdout.toString().trim().split('\n');
      return [c.exitCode, out.filter((l) => l.includes(unit)).length, out.at(-1)!.match(/no key that can be used|NONE FOUND|\d+ COULD NOT BE LOOKED AT/)?.[0]];
    } finally { rmSync(proc, { recursive: true }); }
  };
  const has = (proc: string, pid: number, env: string) => { mkdirSync(`${proc}/${pid}`); writeFileSync(`${proc}/${pid}/environ`, env); writeFileSync(`${proc}/${pid}/cgroup`, `0::/system.slice/x.slice/${unit}\n`); };
  const same = (proc: string) => has(proc, 1, `A=1\0PT_SECRETS_KEY=${key.PT_SECRETS_KEY}\0`);
  expect(ends(key, same)).toEqual([0, 1, undefined]);
  expect(ends(key, (p) => { same(p); mkdirSync(`${p}/2`); })).toEqual([0, 1, undefined]);                                                // it has ended
  expect(ends(key, (p) => { same(p); mkdirSync(`${p}/2/environ`, { recursive: true }); })).toEqual([1, 1, '1 COULD NOT BE LOOKED AT']);   // EISDIR, an error like any other
  expect(ends(key, (p) => has(p, 1, 'A=1\0'))).toEqual([1, 0, 'NONE FOUND']);
  for (const none of [{}, { PT_SECRETS_KEY: 'short' }]) expect(ends(none as any, (p) => has(p, 1, 'PT_SECRETS_KEY=short\0'))).toEqual([1, 0, 'no key that can be used']);
});
