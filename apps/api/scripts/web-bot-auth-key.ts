// Web Bot Auth signing keys (browsers/webBotAuth.ts) in an env profile, without a key ever in a
// command argument, a log, or the terminal.
//
//   bun scripts/web-bot-auth-key.ts show    <dev|staging|prod>        # the public keys and their ids
//   bun scripts/web-bot-auth-key.ts add     <dev|staging|prod>        # a new key, published, not yet signing
//   bun scripts/web-bot-auth-key.ts promote <dev|staging|prod> <kid>  # that key signs from the next deploy
//   bun scripts/web-bot-auth-key.ts retire  <dev|staging|prod> <kid>  # that key is no longer published
//
// Rotation: add, deploy, wait out the directory's cache (max-age 3600 s) and the verifiers' own,
// promote, deploy, wait out a signature's life (60 s) and the caches again, retire, deploy.
// `add` and `promote` need the profile's private key (Dotenv Armor or .env.keys), as `env:get` does.
// The new value is written to the profile as plaintext and encrypted in place at once by dotenvx
// with the profile's public key; only the ciphertext is left to commit.

import { createHash, createPrivateKey, createPublicKey, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const API = resolve(import.meta.dir, '..');
const KEY = 'PT_WEB_BOT_AUTH_KEYS';
// RFC 7638, as browsers/webBotAuth.ts computes it (not imported: that module opens the database).
const jwkThumbprint = (x: string) => createHash('sha256').update(`{"crv":"Ed25519","kty":"OKP","x":"${x}"}`).digest('base64url');
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const [verb, profile, kid] = process.argv.slice(2);
if (!['show', 'add', 'promote', 'retire'].includes(verb ?? '') || !['dev', 'staging', 'prod'].includes(profile ?? '')
  || ((verb === 'promote' || verb === 'retire') && !kid)) {
  console.error('usage: bun scripts/web-bot-auth-key.ts (show|add|promote <kid>|retire <kid>) <dev|staging|prod>');
  process.exit(2);
}
const file = join(API, `.env.${profile}`);

function current(): string[] {
  const r = Bun.spawnSync(['bash', join(API, '../../infra/env.sh'), 'get', profile!, KEY], { stdout: 'pipe', stderr: 'pipe' });
  const v = r.exitCode === 0 ? r.stdout.toString().trim() : '';
  return v.split(',').map((s) => s.trim()).filter(Boolean);
}

const kidOf = (seed: string) => {
  const priv = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, Buffer.from(seed, 'base64url')]), format: 'der', type: 'pkcs8' });
  const x = (createPublicKey(priv).export({ format: 'jwk' }) as { x: string }).x;
  return { x, kid: jwkThumbprint(x) };
};

function show(seeds: string[]) {
  if (!seeds.length) { console.log(`${KEY} is not set in .env.${profile}: Web Bot Auth is off there`); return; }
  seeds.forEach((s, i) => { const { x, kid } = kidOf(s); console.log(`${i === 0 ? 'signs    ' : 'published'} kid=${kid} x=${x}`); });
}

function write(seeds: string[]) {
  const lines = readFileSync(file, 'utf8').split('\n').filter((l) => !l.startsWith(`${KEY}=`));
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  if (seeds.length) lines.push(`${KEY}=${seeds.join(',')}`);
  writeFileSync(file, `${lines.join('\n')}\n`);
  if (!seeds.length) return;
  const bin = join(API, 'node_modules/.bin/dotenvx');
  const cmd = existsSync(bin) ? [bin] : ['bunx', '@dotenvx/dotenvx@2.18.0'];
  const r = Bun.spawnSync([...cmd, 'encrypt', '-f', file, '-k', KEY], { stdout: 'ignore', stderr: 'pipe' });
  const after = readFileSync(file, 'utf8').split('\n').find((l) => l.startsWith(`${KEY}=`)) ?? '';
  if (r.exitCode !== 0 || !after.startsWith(`${KEY}=encrypted:`)) {
    // Never leave the plaintext behind.
    writeFileSync(file, readFileSync(file, 'utf8').split('\n').filter((l) => !l.startsWith(`${KEY}=`)).join('\n'));
    console.error(`dotenvx could not encrypt ${KEY}; the line was removed from .env.${profile}, nothing changed`);
    process.exit(1);
  }
  console.log(`${KEY} updated (encrypted) in .env.${profile}: commit the ciphertext, then deploy`);
}

const seeds = current();
if (verb === 'show') show(seeds);
else if (verb === 'add') {
  const seed = randomBytes(32).toString('base64url');
  write([...seeds, seed]);
  console.log(`added kid=${kidOf(seed).kid}${seeds.length ? ' (published, not signing until promoted)' : ' (the only key: it signs)'}`);
  show([...seeds, seed]);
} else {
  const i = seeds.findIndex((s) => kidOf(s).kid === kid);
  if (i < 0) { console.error(`no key ${kid} in .env.${profile}`); process.exit(1); }
  if (verb === 'retire' && seeds.length > 1 && i === 0) { console.error('the signing key cannot be retired: promote another first'); process.exit(1); }
  const next = verb === 'promote' ? [seeds[i], ...seeds.filter((_, j) => j !== i)] : seeds.filter((_, j) => j !== i);
  write(next);
  show(next);
}
