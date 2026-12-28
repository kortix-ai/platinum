import { expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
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
