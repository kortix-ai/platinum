import { test, expect } from 'bun:test';
import { mkdtempSync, writeFileSync, chmodSync, statSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { DeleteObjectCommand, DeleteObjectsCommand, PutObjectCommand, CopyObjectCommand, GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { decide, type Obj } from '../../lib/decide.ts';
import { AgeLedger, LedgerBuilder, ledgerScope, nextLedger, keyHash } from '../../lib/ageledger.ts';
import { candidatePartSizes, layoutFromFirstPart, multipartEtag, etagShape, uniformLayout, md5hex } from '../../lib/etag.ts';
import { cmpKey, GuardedS3, SOURCE_COMMANDS, TARGET_COMMANDS, credFromVars, describeCred, parseEnvFile, parseDuration, drRoot, isReserved, utcId } from '../../lib/creds.ts';
import { parsePgUrl, pgEnv } from '../../lib/pgurl.ts';

const H = 3600_000;
const obj = (key: string, etag = 'a'.repeat(32), size = 10, lm = 0): Obj => ({ key, etag, size, lm });

// ---------------------------------------------------------------- decide

test('decide: the rule table, exactly', () => {
  const S = 1000 * H, cutoff = S - 24 * H;
  const ctx = { cutoffMs: cutoff, runStartMs: S };
  const old = obj('k', 'a'.repeat(32), 10, S - 48 * H), young = obj('k', 'a'.repeat(32), 10, S - 1 * H);
  const other = obj('k', 'b'.repeat(32), 10, S - 48 * H);
  // exclude
  expect(decide(old, null, 'exclude', ctx).act).toBe('excluded');
  expect(decide(null, old, 'exclude', ctx).act).toBe('excluded');
  // immutable
  expect(decide(old, null, 'immutable', ctx)).toEqual({ act: 'copy', reason: 'missing', minLm: old.lm });
  expect(decide(young, null, 'immutable', ctx)).toEqual({ act: 'defer', minLm: young.lm });
  expect(decide(old, old, 'immutable', ctx).act).toBe('same');
  expect(decide(other, old, 'immutable', ctx).act).toBe('immutable-differs'); // never overwritten
  expect(decide(null, old, 'immutable', ctx).act).toBe('gone-from-source');   // never deleted
  // mutable: no age gate
  expect(decide(young, null, 'mutable', ctx)).toEqual({ act: 'copy', reason: 'missing' });
  expect(decide(other, old, 'mutable', ctx)).toEqual({ act: 'copy', reason: 'changed' });
  expect(decide({ ...old, size: 11 }, old, 'mutable', ctx)).toEqual({ act: 'copy', reason: 'changed' });
  expect(decide(old, old, 'mutable', ctx).act).toBe('same');
  expect(decide(null, old, 'mutable', ctx).act).toBe('gone-from-source');
});

test('decide: the age ledger beats a refreshed LastModified', () => {
  const S = 1000 * H, cutoff = S - 24 * H;
  const refreshed = obj('hot', 'a'.repeat(32), 10, S - 2 * H); // self-copied 2 h ago
  expect(decide(refreshed, null, 'immutable', { cutoffMs: cutoff, runStartMs: S }).act).toBe('defer');
  // An earlier run saw it 30 h ago: it has existed long enough.
  expect(decide(refreshed, null, 'immutable', { cutoffMs: cutoff, runStartMs: S, ledgerMinLm: S - 30 * H })).toEqual({ act: 'copy', reason: 'missing', minLm: S - 30 * H });
  // No LastModified in the listing: observed now, deferred, eligible A later.
  expect(decide(obj('x', 'a'.repeat(32), 1, 0), null, 'immutable', { cutoffMs: cutoff, runStartMs: S })).toEqual({ act: 'defer', minLm: S });
  // min-age 0: everything present is eligible.
  expect(decide(refreshed, null, 'immutable', { cutoffMs: S, runStartMs: S }).act).toBe('copy');
});

test('decide: an unreproducible copy of the same source version counts as same', () => {
  const s = obj('k', 'c'.repeat(32) + '-3', 100), t = obj('k', 'd'.repeat(32) + '-7', 100);
  const ctx = { cutoffMs: 0, runStartMs: 0 };
  expect(decide(s, t, 'mutable', ctx).act).toBe('copy');
  expect(decide(s, t, 'mutable', { ...ctx, unrepro: { srcEtag: s.etag, srcSize: 100, dstEtag: t.etag } }).act).toBe('same-unreproducible');
  // ... but not once the source moved on.
  expect(decide({ ...s, etag: 'e'.repeat(32) }, t, 'mutable', { ...ctx, unrepro: { srcEtag: s.etag, srcSize: 100, dstEtag: t.etag } }).act).toBe('copy');
});

// ---------------------------------------------------------------- age ledger

test('age ledger: round trip, lookup, scope guard', () => {
  const scope = ledgerScope('https://s3.example', 'b', 'eu');
  const b = new LedgerBuilder();
  for (let i = 0; i < 5000; i++) b.add(`prod/chunks/${i}`, (1_700_000_000 + i) * 1000);
  b.add('prod/chunks/7', 1_600_000_000_000); // a second, earlier sighting: min wins
  const l = nextLedger(AgeLedger.empty(), [b.raw()], { complete: true, runId: '20261221T000000Z', nowMs: 1 });
  expect(l.size).toBe(5000);
  expect(l.get('prod/chunks/7')).toBe(1_600_000_000_000);
  expect(l.get('prod/chunks/4999')).toBe((1_700_000_000 + 4999) * 1000);
  expect(l.get('prod/chunks/nope')).toBeUndefined();
  const back = AgeLedger.parse(l.serialize(scope), scope);
  expect(back.size).toBe(5000);
  expect(back.baseRunId).toBe('20261221T000000Z');
  expect(back.get('prod/chunks/123')).toBe((1_700_000_000 + 123) * 1000);
  expect(() => AgeLedger.parse(l.serialize(scope), ledgerScope('https://s3.example', 'other', 'eu'))).toThrow(/another source/);
  const corrupt = Buffer.from(l.serialize(scope)); corrupt.writeUInt32LE(4999, 12);
  expect(() => AgeLedger.parse(corrupt, scope)).toThrow(/size/);
});

test('age ledger: a complete run replaces, an aborted run merges (min)', () => {
  const b1 = new LedgerBuilder(); b1.add('a', 1000_000); b1.add('b', 2000_000);
  const old = nextLedger(AgeLedger.empty(), [b1.raw()], { complete: true, runId: 'R1', nowMs: 0 });
  const b2 = new LedgerBuilder(); b2.add('b', 1500_000); b2.add('c', 3000_000);
  const merged = nextLedger(old, [b2.raw()], { complete: false, runId: 'R2', nowMs: 0 });
  expect([merged.get('a'), merged.get('b'), merged.get('c'), merged.baseRunId]).toEqual([1000_000, 1500_000, 3000_000, 'R1']);
  const replaced = nextLedger(old, [b2.raw()], { complete: true, runId: 'R2', nowMs: 0 });
  expect([replaced.get('a'), replaced.get('b'), replaced.get('c'), replaced.baseRunId]).toEqual([undefined, 1500_000, 3000_000, 'R2']);
  expect(keyHash('x')).toEqual(keyHash('x'));
});

// ---------------------------------------------------------------- etags

test('multipart ETag and layouts', () => {
  const parts = [Buffer.from('hello'), Buffer.from('world!')];
  const want = createHash('md5').update(Buffer.concat(parts.map((p) => createHash('md5').update(p).digest()))).digest('hex') + '-2';
  expect(multipartEtag(parts.map(md5hex))).toBe(want);
  expect(etagShape('d41d8cd98f00b204e9800998ecf8427e')).toEqual({ kind: 'md5', md5: 'd41d8cd98f00b204e9800998ecf8427e' });
  expect(etagShape('d41d8cd98f00b204e9800998ecf8427e-12')).toEqual({ kind: 'multipart', parts: 12 });
  expect(etagShape('nope').kind).toBe('other');
  const MiB = 1 << 20;
  expect(candidatePartSizes(130 * MiB, 3)[0]).toBe(64 * MiB);
  expect(candidatePartSizes(12 * MiB, 3)[0]).toBe(5 * MiB);
  expect(candidatePartSizes(100 * 1024, 1)[0]).toBe(64 * MiB);
  expect(uniformLayout(130 * MiB, 64 * MiB)).toEqual([64 * MiB, 64 * MiB, 2 * MiB]);
  expect(layoutFromFirstPart(130 * MiB, 3, 64 * MiB)).toEqual([64 * MiB, 64 * MiB, 2 * MiB]);
  expect(layoutFromFirstPart(130 * MiB, 3, 50 * MiB)).toEqual([50 * MiB, 50 * MiB, 30 * MiB]);
  expect(layoutFromFirstPart(130 * MiB, 3, 40 * MiB)).toBeNull(); // last part (50) would exceed part 1: ask every part
  expect(layoutFromFirstPart(100, 1, 100)).toEqual([100]);
});

// ---------------------------------------------------------------- keys, creds, guards

test('cmpKey equals UTF-8 byte order (randomized, incl. surrogates vs U+E000..)', () => {
  const alphabet = ['a', 'B', '0', '-', '_', '.', '/', '~', 'é', 'ÿ', 'Ā', '', '￿', '😀', '𝄞', '中', ' '];
  for (let i = 0; i < 50_000; i++) {
    const mk = () => Array.from({ length: 1 + Math.floor(Math.random() * 6) }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join('');
    const x = mk(), y = mk();
    expect(cmpKey(x, y)).toBe(Math.sign(Buffer.compare(Buffer.from(x), Buffer.from(y))));
  }
});

test('guarded clients: the source cannot be written, the target cannot be deleted from', async () => {
  const c = new S3Client({ region: 'us-east-1', endpoint: 'http://127.0.0.1:1', credentials: { accessKeyId: 'x', secretAccessKey: 'y' } });
  const src = new GuardedS3(c, SOURCE_COMMANDS, 'source'), dst = new GuardedS3(c, TARGET_COMMANDS, 'target');
  for (const cmd of [new PutObjectCommand({ Bucket: 'b', Key: 'k' }), new CopyObjectCommand({ Bucket: 'b', Key: 'k', CopySource: 'b/j' }), new DeleteObjectCommand({ Bucket: 'b', Key: 'k' })]) {
    await expect(src.send(cmd)).rejects.toThrow(/refused/);
  }
  for (const cmd of [new DeleteObjectCommand({ Bucket: 'b', Key: 'k' }), new DeleteObjectsCommand({ Bucket: 'b', Delete: { Objects: [] } }), new CopyObjectCommand({ Bucket: 'b', Key: 'k', CopySource: 'b/j' })]) {
    await expect(dst.send(cmd)).rejects.toThrow(/refused/);
  }
  // An allowed command goes through to the (unreachable) network.
  await expect(src.send(new GetObjectCommand({ Bucket: 'b', Key: 'k' }))).rejects.not.toThrow(/refused/);
});

test('credential files: 0600 only; secrets never in describe()', () => {
  const d = mkdtempSync(join(tmpdir(), 'dr-unit-'));
  const f = join(d, 'c.env');
  writeFileSync(f, 'PT_DR_S3_ENDPOINT=s3.example\nPT_DR_S3_BUCKET=b\nPT_DR_S3_ACCESS_KEY=AKIAEXAMPLE1234\nPT_DR_S3_SECRET_KEY="s3cr3t"\nPT_DR_S3_PREFIX=/dr/\n');
  chmodSync(f, 0o644);
  expect(() => parseEnvFile(f)).toThrow(/refusing/);
  chmodSync(f, 0o600);
  const c = credFromVars(parseEnvFile(f), 'PT_DR_S3_', f);
  expect([c.endpoint, c.prefix, c.secretAccessKey]).toEqual(['https://s3.example', 'dr', 's3cr3t']);
  expect(JSON.stringify(describeCred(c))).not.toContain('s3cr3t');
  expect(JSON.stringify(describeCred(c))).not.toContain('AKIAEXAMPLE');
  expect(() => credFromVars({}, 'PT_S3_', 'env')).toThrow(/PT_S3_ENDPOINT/);
  expect(drRoot(c, 'eu')).toBe('dr/eu/');
  expect(() => drRoot(c, 'EU/../x')).toThrow();
  expect(isReserved('runs/x.json') && isReserved('db/x') && !isReserved('prod/db/x')).toBe(true);
  expect([parseDuration('24h'), parseDuration('90s'), parseDuration('2d')]).toEqual([24 * H, 90_000, 48 * H]);
  expect(utcId(Date.UTC(2026, 11, 21, 4, 5, 6, 789))).toBe('20261221T040506Z');
});

test('pgurl: libpq env without the password; pgpass is 0600 and escaped', () => {
  const d = mkdtempSync(join(tmpdir(), 'dr-pg-'));
  const url = 'postgresql://dr%40user:p%3Ass%5Cw0rd@db.example:6543/plat?sslmode=verify-full&application_name=x';
  const env = pgEnv(url, d);
  expect(env).toMatchObject({ PGHOST: 'db.example', PGPORT: '6543', PGDATABASE: 'plat', PGUSER: 'dr@user', PGSSLMODE: 'verify-full', PGAPPNAME: 'x' });
  expect(JSON.stringify(env)).not.toContain('w0rd');
  expect(statSync(env.PGPASSFILE!).mode & 0o777).toBe(0o600);
  expect(readFileSync(env.PGPASSFILE!, 'utf8')).toBe('*:*:*:dr@user:p\\:ss\\\\w0rd\n');
  expect(() => parsePgUrl('mysql://u:p@h/db')).toThrow(/scheme/);
  expect(() => parsePgUrl('postgres://u:p@h/db?sslpassword=x')).toThrow(/not supported/);
  expect(pgEnv('postgres://u@127.0.0.1/db', d).PGPASSFILE).toBeUndefined();
});
