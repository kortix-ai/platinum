// Prestart (cdp-proxy.cjs, image.ts PROXY_PRESTART): a proxy started before the template's image is
// taken waits at its first statement until the create's hold releases it, then runs as a cold start.
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConnection } from 'node:net';
import { execFileSync } from 'node:child_process';

const PROXY = join(import.meta.dir, 'cdp-proxy.cjs');
const dirs: string[] = [];
const procs: { kill: () => void }[] = [];
afterEach(() => { for (const p of procs.splice(0)) p.kill(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const listening = (port: number) => new Promise<boolean>((resolve) => {
  const s = createConnection({ host: '127.0.0.1', port }, () => { s.destroy(); resolve(true); });
  s.on('error', () => resolve(false));
});
const freePort = () => 20000 + Math.floor(Math.random() * 10000);

test('a prestarted proxy listens only once its hold releases it', async () => {
  const d = mkdtempSync(join(tmpdir(), 'prestart-')); dirs.push(d);
  const fifo = join(d, 'go'), env = join(d, 'release.env'), port = freePort();
  execFileSync('mkfifo', [fifo]);
  const p = Bun.spawn(['node', PROXY], {
    env: { ...process.env, PT_PROXY_PORT: String(port), PT_CHROMIUM_PORT: String(port + 1), PT_RUN_DIR: d,
      PT_PROXY_PRESTART_FIFO: fifo, PT_PROXY_RELEASE_ENV: env },
    stdout: 'pipe', stderr: 'pipe',
  });
  procs.push(p);
  await Bun.sleep(700);
  expect(await listening(port)).toBe(false);
  writeFileSync(env, 'PT_BROWSER_START=2\nPT_BROWSER_CAMO=4\nNOT_OURS=1\n');
  writeFileSync(fifo, 'go\n');
  let up = false;
  for (let i = 0; i < 100 && !up; i++) { await Bun.sleep(20); up = await listening(port); }
  expect(up).toBe(true);
  // The record of a full release, with a sample of the draws (giga browsers.proxy_prestart compares two).
  const first = (await p.stdout.getReader().read()).value;
  expect(new TextDecoder().decode(first)).toMatch(/^\[cdp-proxy\] released from prestart sample=[0-9a-f]{16}-[0-9a-z]+\n/);
});

test('a proxy released without the create\'s env says so, and never logs a release', async () => {
  const d = mkdtempSync(join(tmpdir(), 'prestart-')); dirs.push(d);
  const fifo = join(d, 'go'), port = freePort();
  execFileSync('mkfifo', [fifo]);
  const p = Bun.spawn(['node', PROXY], {
    env: { ...process.env, PT_PROXY_PORT: String(port), PT_CHROMIUM_PORT: String(port + 1), PT_RUN_DIR: d,
      PT_PROXY_PRESTART_FIFO: fifo, PT_PROXY_RELEASE_ENV: join(d, 'missing.env') },
    stdout: 'pipe', stderr: 'pipe',
  });
  procs.push(p);
  await Bun.sleep(500);
  writeFileSync(fifo, 'go\n');
  const out = new TextDecoder().decode((await p.stdout.getReader().read()).value);
  expect(out).toStartWith("[cdp-proxy] prestart: released without the create's env");
  expect(out).not.toContain('released from prestart');
});

/** kernelRandom from the proxy's own source, run against a fake /dev/urandom that hands out `byte`. */
function kernelRandomWith(byte: number) {
  const src = readFileSync(PROXY, 'utf8');
  const fn = src.slice(src.indexOf('// kernelRandom:begin'), src.indexOf('// kernelRandom:end'));
  const install = new Function(`${fn}; return kernelRandom;`)();
  const opened: string[] = []; let reads = 0;
  const fs = {
    openSync: (f: string) => { opened.push(f); return 9; },
    readSync: (_fd: number, b: Buffer, o: number, n: number) => { b.fill(byte, o, o + n); reads++; return n; },
    closeSync: () => {},
  };
  // As in node 22: getRandomValues on the module is a getter that forwards to the WebCrypto object.
  const real = require('node:crypto');
  const web: any = {}, g: any = { Math: {}, crypto: web };
  const crypto: any = { webcrypto: web, createECDH: real.createECDH, createPrivateKey: real.createPrivateKey, createPublicKey: real.createPublicKey, generateKeyPairSync: real.generateKeyPairSync };
  Object.defineProperty(crypto, 'getRandomValues', { get: () => (v: Uint8Array) => web.getRandomValues(v), configurable: false });
  install(fs, crypto, g);
  return { crypto, g, opened, reads: () => reads };
}

test('after its release every random value the proxy draws comes from the kernel pool', async () => {
  const k = kernelRandomWith(0xff);
  expect(k.reads()).toBe(0); // nothing is read before the first draw: the image holds no pool
  expect(k.crypto.randomBytes(4).toString('hex')).toBe('ffffffff');
  expect(k.g.Math.random()).toBe(1 - 2 ** -53);
  expect(k.crypto.randomUUID()).toBe('ffffffff-ffff-4fff-bfff-ffffffffffff');
  expect(k.crypto.webcrypto.randomUUID).toBe(k.crypto.randomUUID);
  const u = new Uint8Array(3); expect([...k.crypto.getRandomValues(u)]).toEqual([255, 255, 255]);
  expect([...k.g.crypto.getRandomValues(new Uint8Array(2))]).toEqual([255, 255]);
  const b = Buffer.alloc(4); k.crypto.randomFillSync(b, 1, 2); expect(b.toString('hex')).toBe('00ffff00');
  expect((await new Promise<Buffer>((r) => k.crypto.randomBytes(3, (_e: unknown, x: Buffer) => r(x)))).toString('hex')).toBe('ffffff');
  expect(k.crypto.randomBytes(5000).length).toBe(5000); // a large draw is read directly
  expect(new Set(k.opened)).toEqual(new Set(['/dev/urandom']));
  // The proof certificate's EC key: its secret is the pool's bytes, not OpenSSL's draw.
  const one = kernelRandomWith(1);
  const { privateKey, publicKey } = one.crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  expect(privateKey.export({ format: 'jwk' }).d).toBe(Buffer.alloc(32, 1).toString('base64url'));
  expect(publicKey.asymmetricKeyType).toBe('ec');
  const z = kernelRandomWith(0);
  expect(z.g.Math.random()).toBe(0);
  expect(z.crypto.randomInt(5, 9)).toBe(5);
});

test('the release replaces the random sources before anything reads the create\'s env', () => {
  const src = readFileSync(PROXY, 'utf8');
  const block = src.slice(src.indexOf('if (process.env.PT_PROXY_PRESTART_FIFO) {'), src.indexOf('// kernelRandom:begin'));
  const fifoRead = block.indexOf('fs0.readFileSync(process.env.PT_PROXY_PRESTART_FIFO)');
  const install = block.indexOf("kernelRandom(fs0, require('crypto'), globalThis);");
  const envRead = block.indexOf('fs0.readFileSync(process.env.PT_PROXY_RELEASE_ENV');
  expect(fifoRead).toBeGreaterThan(0);
  expect(install).toBeGreaterThan(fifoRead);
  expect(envRead).toBeGreaterThan(install);
  // Nothing between the FIFO read and the install draws.
  expect(block.slice(fifoRead, install)).not.toMatch(/Math\.random|randomBytes|getRandomValues|randomUUID/);
});

test('no module the proxy loads draws from OpenSSL where kernelRandom cannot replace it', () => {
  // The one key the guest modules generate is the proof's EC P-256 key, which kernelRandom makes itself.
  for (const f of ['cdp-proxy.cjs', 'cdp-filter.cjs', 'captcha-solver.cjs', 'origin-guard.cjs', 'screen.cjs', 'stealth.cjs']) {
    const src = readFileSync(join(import.meta.dir, f), 'utf8')
      .replace("crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })", 'KERNEL_RANDOM_EC_KEY')
      .replace(/\/\/ kernelRandom:begin[\s\S]*\/\/ kernelRandom:end/, '');
    const hit = src.match(/generateKeyPair(Sync)?\(|generateKey(Sync)?\(|\.generateKeys\(|createDiffieHellman|generatePrime/);
    expect({ f, hit: hit?.[0] ?? null }).toEqual({ f, hit: null });
  }
  expect(readFileSync(join(import.meta.dir, 'cdp-filter.cjs'), 'utf8')).toContain("crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })");
});

test('nothing above the prestart block reads the env or draws a random value', () => {
  const src = readFileSync(PROXY, 'utf8');
  const block = src.indexOf('if (process.env.PT_PROXY_PRESTART_FIFO) {');
  expect(block).toBeGreaterThan(0);
  const before = src.slice(0, block).split('\n').filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('*') && !l.trim().startsWith('/*'));
  expect(before.join('\n')).not.toMatch(/process\.env|Math\.random|randomBytes|getRandomValues|randomUUID|require\(/);
  // The class name comes from the kernel's pool, reseeded on each restore, not node's generator.
  expect(src).not.toMatch(/CLASS_NAME = .*randomBytes/);
  expect(src).toContain("fs.openSync('/dev/urandom', 'r')");
});
