// The init script (stealth.cjs) against CreepJS's own lie checks (fixtures/creepjs-lies.cjs) and
// against the native errors a page reads, in V8: node's vm, a realm of the engine Chromium has (bun
// runs JavaScriptCore, whose stacks read otherwise). Each probe runs twice, in a realm without the
// script and in one with it, and the two must read the same. guest.e2e.test.ts does the same in
// Chromium itself.
//
// The finding this guards (Dev, 2026-12-04): Function.prototype.toString's error lost its native
// frame ("at Function.toString (<anonymous>)"), so CreepJS's "failed object toString error" fired on
// every function it probed (204 lies) and it named the browser "puppeteer-extra".

import { afterAll, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fingerprintFor } from '../fingerprint';
import { createHash } from 'node:crypto';
import { BROWSER_SUPERVISOR, guestFiles } from '../image';

const SOURCE = join(import.meta.dir, 'stealth.cjs');
// What the guest runs: the file as the image's bundle carries it (minified).
const shipped = mkdtempSync(join(tmpdir(), 'pt-stealth-shipped-'));
afterAll(() => rmSync(shipped, { recursive: true, force: true }));
const SHIPPED = join(shipped, 'stealth.cjs');
writeFileSync(SHIPPED, guestFiles(BROWSER_SUPERVISOR)['stealth.cjs']);
const LIES = join(import.meta.dir, 'fixtures', 'creepjs-lies.cjs');

// A Navigator whose platform and deviceMemory are native accessors (Map's size getter, as in
// stealth.test.ts), and an object the console guard can wrap; the rest of the realm is V8's own.
const SETUP = `globalThis.self = globalThis;
  const get = Object.getOwnPropertyDescriptor(Map.prototype, 'size').get;
  globalThis.Navigator = class Navigator extends Map {};
  for (const k of ['platform', 'deviceMemory']) Object.defineProperty(Navigator.prototype, k, { get, configurable: true, enumerable: true });
  globalThis.navigator = new Navigator();`;

// The same source in both realms, so every frame of the page's reads the same line and column.
const PROBE = `(() => {
  const r = {};
  function you() { return Object.create(Math.max).toString(); }
  function cant() { return you(); }
  function hide() { return cant(); }
  const st = (f) => { try { f(); return 'no error'; } catch (e) { return e.stack; } };
  r.creepjs = st(hide);
  r.proxy = st(() => Object.create(new Proxy(Math.max, {})).toString());
  r.number = st(() => Function.prototype.toString.call(1));
  r.applied = st(() => Reflect.apply(Function.prototype.toString, {}, []));
  r.getterOf = st(() => Function.prototype.toString.call(Object.create(Object.getOwnPropertyDescriptor(Navigator.prototype, 'platform').get)));
  Error.stackTraceLimit = 2; r.limit2 = st(hide);
  Error.stackTraceLimit = 1; r.limit1 = st(hide);
  Error.stackTraceLimit = 0; r.limit0 = st(hide);
  Error.stackTraceLimit = 2.9; r.limitFraction = st(hide);
  Error.stackTraceLimit = 'x'; r.limitNaN = st(hide);
  Error.stackTraceLimit = 10;
  // A formatter of the page's: called once, at the first read, with the native call sites.
  let calls = 0;
  Error.prepareStackTrace = (e, sites) => { calls++; return sites.map((c) => [c.getFunctionName(), c.getTypeName(), c.getLineNumber(), String(c)]); };
  let err; try { hide(); } catch (e) { err = e; }
  r.callsBeforeRead = calls; r.prepared = err.stack; r.callsAfterRead = calls; r.readAgain = err.stack === r.prepared;
  delete Error.prepareStackTrace;
  // One as a getter on Error, which V8 calls too.
  Object.defineProperty(Error, 'prepareStackTrace', { configurable: true, get: () => () => 'formatted by a getter' });
  r.getterFormatter = st(hide);
  delete Error.prepareStackTrace;
  // The error's own stack property: V8's accessor, shared by every error.
  try { hide(); } catch (e) { const d = Object.getOwnPropertyDescriptor(e, 'stack'), n = Object.getOwnPropertyDescriptor(new Error(), 'stack'); r.accessor = [d.get === n.get, d.set === n.set, d.enumerable, d.configurable]; }
  // What the page set on Error is what it finds there after: nothing of ours is left on it.
  r.errorKeys = Reflect.ownKeys(Error).map(String).sort();
  r.limitDesc = Object.getOwnPropertyDescriptor(Error, 'stackTraceLimit');
  // A message the page changes before the first read: what V8 does with it (it reads it then).
  try { hide(); } catch (e) { e.message = 'changed'; r.messageChanged = e.stack.split('\\n')[0]; }
  return r;
})()`;

const TARGETS = [['Function', { target: ['toString'] }], ['Math', {}], ['Date', { target: ['getTime', 'toString', 'getTimezoneOffset', 'valueOf'] }],
  ['Array', { target: ['push', 'slice', 'join'] }], ['Navigator', {}], ['JSON', {}], ['Reflect', {}]];

/** Runs SETUP, the init script (or not; twice, as the proxy can into a service worker), CreepJS's
 *  checks and PROBE in a fresh V8 realm. */
function inV8(fp: unknown, copies = 1, stealth = SOURCE) {
  const program = `
    const vm = require('vm');
    const { scriptFor } = require(${JSON.stringify(stealth)});
    const { creepjsLies } = require(${JSON.stringify(LIES)});
    const fp = JSON.parse(process.argv[1]);
    const ctx = vm.createContext({});
    vm.runInContext(${JSON.stringify(SETUP)}, ctx);
    if (fp) { const script = scriptFor(fp, false); for (let i = 0; i < ${copies}; i++) vm.runInContext(script, ctx); }
    const creepjs = vm.runInContext('(' + creepjsLies + ')(' + ${JSON.stringify(JSON.stringify(TARGETS))} + ')', ctx);
    const probe = vm.runInContext(${JSON.stringify(PROBE)}, ctx);
    process.stdout.write(JSON.stringify({ creepjs, probe }));`;
  // Wave 3 is the proxy's choice by its env (image.ts CAMO_ENV): on for every run here.
  const r = spawnSync('node', ['-e', program, JSON.stringify(fp ?? null)], { encoding: 'utf8', timeout: 30_000, env: { ...process.env, PT_BROWSER_CAMO: '3' } });
  if (r.status !== 0) throw new Error(`node: ${r.stderr || r.error}`);
  return JSON.parse(r.stdout);
}

for (const [platform, stealth] of [['linux', SOURCE], ['windows', SOURCE], ['linux', SHIPPED]] as const) {
  test(`${platform}, ${stealth === SHIPPED ? 'the shipped (minified) script' : 'the source'}: every probed function passes CreepJS's lie checks as the native one does, and its errors read as the native's`, () => {
    const fp = fingerprintFor(`lies-${platform}`, { country: 'US', platform }, undefined, true);
    const bare = inV8(null), ours = inV8(fp, 1, stealth);
    // The stand-in getters replaced here are Map's size getter, whose source text says "size": as
    // "get platform" CreepJS reads "failed toString" for them (in Chromium, where the text is the
    // native platform getter's, it does not: guest.e2e.test.ts). That is the only difference.
    const standIn = (lies: Record<string, string[]>) => Object.fromEntries(Object.entries(lies)
      .map(([k, v]) => [k, /^Navigator\./.test(k) ? v.filter((x) => x !== 'failed toString') : v]).filter(([, v]) => v.length));
    expect(standIn(ours.creepjs.lies)).toEqual({});
    expect(bare.creepjs.lies).toEqual({});
    expect(ours.creepjs.stacks).toEqual(bare.creepjs.stacks);
    expect(ours.creepjs.stacks.objectCreate[1]).toBe('at Function.toString (<anonymous>)');
    expect(ours.creepjs.stacks.objectCreateProxy[1]).toBe('at Object.toString (<anonymous>)');
    // Every native error the page reads is the one it reads with no script: frames, limits, its
    // formatter's call sites, the accessor, Error itself afterwards. Two things V8 does lazily, at
    // the first read of the stack, happen when the error is thrown instead (the stack is set then,
    // through V8's own setter; no lazy stack can hold a frame that is gone): a formatter of the
    // page's runs before the read, and a message changed between the throw and the read is not in
    // the stack's first line. Neither is anything CreepJS or another detector here reads.
    const { callsBeforeRead, messageChanged, ...rest } = ours.probe;
    const { callsBeforeRead: bareBefore, messageChanged: bareChanged, ...bareRest } = bare.probe;
    expect(rest).toEqual(bareRest);
    expect([bareBefore, bareChanged]).toEqual([0, 'TypeError: changed']);
    expect([callsBeforeRead, messageChanged]).toEqual([1, "TypeError: Function.prototype.toString requires that 'this' be a Function"]);
    expect(bare.probe.creepjs.split('\n').slice(1, 3).map((l: string) => l.trim().split(' (')[0])).toEqual(['at Function.toString', 'at you']);
    expect(bare.probe.prepared[0].slice(0, 3)).toEqual(['toString', 'Function', null]);
    expect(bare.probe.limit2.split('\n')).toHaveLength(3);
  });
}

test.each([['the source', SOURCE], ['the shipped (minified) script', SHIPPED]])('%s, injected twice into one realm (the proxy reaches a service worker twice), runs once: nothing lies', (_, stealth) => {
  const fp = fingerprintFor('lies-twice', { country: 'US', platform: 'windows' }, undefined, true);
  const bare = inV8(null), twice = inV8(fp, 2, stealth);
  expect(twice.creepjs.stacks).toEqual(bare.creepjs.stacks);
  const { callsBeforeRead, messageChanged, ...rest } = twice.probe;
  const { callsBeforeRead: b1, messageChanged: b2, ...bareRest } = bare.probe;
  expect(rest).toEqual(bareRest);
});

// Wave 3 off (no PT_BROWSER_CAMO in the proxy's env): the init script every browser had before, byte
// for byte. gh/main df4edce6d's stealth.cjs is this file's start, unchanged (its digest): wave 3 is
// only appended after it. The scripts are read in node, as the guest's proxy reads them (bun's require
// prints a function's text anew).
const MAIN_STEALTH_END = "if (typeof module !== 'undefined') module.exports = { ptStealth, scriptFor };\n";
function scriptsInNode(file: string, fps: unknown[], camo?: string): { ptStealth: string; ptStealth3?: string; scripts: string[] } {
  const program = `const m = require(process.argv[1]), fps = JSON.parse(process.argv[2]), scripts = [];
    for (const f of fps) for (const w of [false, true]) for (const g of [false, true]) scripts.push(m.scriptFor(f, w, g));
    process.stdout.write(JSON.stringify({ ptStealth: m.ptStealth.toString(), ptStealth3: m.ptStealth3 && m.ptStealth3.toString(), scripts }));`;
  const env: Record<string, string | undefined> = { ...process.env, PT_BROWSER_CAMO: camo };
  if (camo === undefined) delete env.PT_BROWSER_CAMO;
  const r = spawnSync('node', ['-e', program, file, JSON.stringify(fps)], { encoding: 'utf8', timeout: 30_000, env, maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`node: ${r.stderr || r.error}`);
  return JSON.parse(r.stdout);
}

test('wave 3 off: the init script is the one every browser had before, byte for byte', () => {
  const sha = (x: string) => createHash('sha256').update(x).digest('hex').slice(0, 16);
  const text = readFileSync(SOURCE, 'utf8');
  const mainPart = text.slice(0, text.indexOf(MAIN_STEALTH_END) + MAIN_STEALTH_END.length);
  expect(sha(mainPart)).toBe('1e88cb216af08f59');
  const fps = (['linux', 'windows', 'mac'] as const).map((pl) => fingerprintFor(`pin-${pl}`, { country: 'US', platform: pl }, '155.0.8059.84'));
  // gh/main's file, as is and minified as gh/main's image.ts minified it (whitespace and syntax, never
  // made strict), beside this branch's source and its shipped (bundled) file.
  const mainSrc = join(shipped, 'main-source.cjs'), mainMin = join(shipped, 'main-shipped.cjs');
  writeFileSync(mainSrc, mainPart);
  writeFileSync(mainMin, new Bun.Transpiler({ loader: 'js', minify: { whitespace: true, syntax: true, identifiers: false } } as ConstructorParameters<typeof Bun.Transpiler>[0]).transformSync(mainPart));
  const [src, ship, mSrc, mShip] = [SOURCE, SHIPPED, mainSrc, mainMin].map((f) => scriptsInNode(f, fps));
  expect(src.ptStealth).toBe(mSrc.ptStealth);
  expect(src.scripts).toEqual(mSrc.scripts);
  expect(ship.ptStealth).toBe(mShip.ptStealth);
  expect(ship.scripts).toEqual(mShip.scripts);
  expect(ship.ptStealth).not.toContain('use strict');
  expect(ship.scripts.every((x) => x.startsWith(`(${ship.ptStealth})(`))).toBe(true);
  // Any other value: off too. 3 (the create's PT_BROWSER_CAMO=3): the wave-3 script, strict, read at each call.
  expect(scriptsInNode(SHIPPED, fps, '1').scripts).toEqual(mShip.scripts);
  const on = scriptsInNode(SHIPPED, fps.map((_, i) => fingerprintFor(`pin-on-${i}`, { country: 'US', platform: 'linux' }, '155.0.8059.84', true)), '3');
  expect(on.ptStealth3).toMatch(/^function ptStealth3\([^)]*\)\{"use strict";/);
  expect(on.scripts.every((x) => x.startsWith(`(${on.ptStealth3})(`))).toBe(true);
});

// Camouflage wave 4 (PT_BROWSER_CAMO=4): wave 3's script, with the one field only wave 4 reads. A
// Windows or macOS fingerprint's gzip CompressionStream writes that OS's zlib byte at offset 9 of
// its header (fingerprint-scan.com reads it): 10 and 19, where the guest's own zlib writes 3.
test('wave 4: the wave-3 script plus gzipOs (Windows 10, macOS 19, none on Linux); wave 3 unchanged', () => {
  const fps = (['linux', 'windows', 'mac'] as const).map((pl) => fingerprintFor(`pin4-${pl}`, { country: 'US', platform: pl }, '155.0.8059.84', true));
  const program = `const m = require(process.argv[1]), fps = JSON.parse(process.argv[2]), out = {};
    for (const w of ['3', '4']) { process.env.PT_BROWSER_CAMO = w; out[w] = fps.map((f) => m.scriptFor(f, false, false)); }
    process.stdout.write(JSON.stringify(out));`;
  const r = spawnSync('node', ['-e', program, SHIPPED, JSON.stringify(fps)], { encoding: 'utf8', timeout: 30_000, maxBuffer: 1 << 28 });
  expect(r.status).toBe(0);
  const out = JSON.parse(r.stdout) as Record<'3' | '4', string[]>;
  // Linux: wave 4's script is wave 3's, byte for byte; Windows and macOS: the same but for gzipOs.
  expect(out['4'][0]).toBe(out['3'][0]);
  expect(out['3'].some((x) => x.includes('"gzipOs"'))).toBe(false);
  expect(out['4'][1]).toBe(out['3'][1].replace(/,"mark":"([0-9a-f]+)"\}/, ',"mark":"$1","gzipOs":10}'));
  expect(out['4'][2]).toBe(out['3'][2].replace(/,"mark":"([0-9a-f]+)"\}/, ',"mark":"$1","gzipOs":19}'));
});

test('wave 4: a gzip CompressionStream says Windows (10) at byte 9; the rest, deflate, deflate-raw and the decompressed data are Chromium\'s', () => {
  const program = `const { ptStealth3 } = require(process.argv[1]);
    const run = async (fmt, data) => new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new CompressionStream(fmt))).arrayBuffer());
    const byReader = async (fmt, data) => { const cs = new CompressionStream(fmt); const w = cs.writable.getWriter(); w.write(new TextEncoder().encode(data)); w.close();
      const parts = []; for (const rd = cs.readable.getReader();;) { const x = await rd.read(); if (x.done) break; parts.push(...x.value); } return new Uint8Array(parts); };
    (async () => {
      const before = { gz: await run('gzip', 'x'), big: await run('gzip', 'y'.repeat(300000)), d: await run('deflate', 'x'), raw: await run('deflate-raw', 'x') };
      globalThis.self = globalThis;
      ptStealth3({ gzipOs: 10, mark: 'm' }, false);
      const after = { gz: await run('gzip', 'x'), big: await run('gzip', 'y'.repeat(300000)), d: await run('deflate', 'x'), raw: await run('deflate-raw', 'x'), reader: await byReader('gzip', 'x') };
      const cs = new CompressionStream('gzip');
      const text = await new Response(new Blob([after.big]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
      let wrong = null; try { Object.getOwnPropertyDescriptor(CompressionStream.prototype, 'readable').get.call({}); } catch (e) { wrong = e instanceof TypeError; }
      const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
      process.stdout.write(JSON.stringify({
        before9: before.gz[9], after9: after.gz[9], big9: after.big[9], reader9: after.reader[9],
        restSame: same(before.gz.subarray(10), after.gz.subarray(10)) && same(before.gz.subarray(0, 9), after.gz.subarray(0, 9)),
        bigSame: same(before.big.subarray(10), after.big.subarray(10)), deflateSame: same(before.d, after.d), rawSame: same(before.raw, after.raw),
        roundTrip: text.length === 300000, oneReadable: cs.readable === cs.readable, wrongReceiverThrows: wrong,
      }));
    })();`;
  const r = spawnSync('node', ['-e', program, SHIPPED], { encoding: 'utf8', timeout: 30_000 });
  expect(r.stderr).toBe('');
  expect(JSON.parse(r.stdout)).toEqual({
    before9: 3, after9: 10, big9: 10, reader9: 10, restSame: true, bigSame: true, deflateSame: true, rawSame: true,
    roundTrip: true, oneReadable: true, wrongReceiverThrows: true,
  });
});
