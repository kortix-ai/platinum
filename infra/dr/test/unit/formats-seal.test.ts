import { test, expect } from 'bun:test';
import {
  chunkKey, chunkPrefixFromManifestKey, commitDir, decodeEnvelope, encodeEnvelope, objKey, parseCasManifest, parseImageJson,
  parseIndexRoot, parseMapSegment, parseRecipePacks,
} from '../../lib/formats.ts';
import { evaluateSeal, type RunFile } from '../../lib/runfile.ts';
import { casManifest, encodeIndexRoot, encodeMapSegment, encodeRecipe, imageJson, sha256 } from '../fixtures.ts';

const s = (n: number) => sha256(`x${n}`);

test('formats: envelope, image.json, map segment (holes), index root, recipe', () => {
  const raw = new TextEncoder().encode('hello hello hello hello');
  expect(new TextDecoder().decode(decodeEnvelope(encodeEnvelope(raw)))).toBe('hello hello hello hello');
  expect(decodeEnvelope(raw)).toBe(raw); // v1: raw bytes
  expect(parseImageJson(imageJson([s(1), null, s(2)])).segments).toEqual([s(1), null, s(2)]);
  expect(parseMapSegment(encodeEnvelope(encodeMapSegment([s(3), null, s(4)])))).toEqual([s(3), s(4)]);
  const ir = parseIndexRoot(encodeIndexRoot([s(5), s(6)], [s(7)]));
  expect([ir.pages, ir.inoPages]).toEqual([[s(5), s(6)], [s(7)]]);
  expect(parseRecipePacks(encodeEnvelope(encodeRecipe([s(8), s(9)])))).toEqual([s(8), s(9)]);
  expect(() => parseMapSegment(encodeIndexRoot([], []))).toThrow(/magic/);
});

test('formats: CAS manifest validation and key derivation (cas/materialize.go)', () => {
  const m = casManifest([s(1), s(2), s(3)], 1048576, 2 * 1048576 + 5);
  expect(parseCasManifest(new TextEncoder().encode(JSON.stringify(m))).chunkCount).toBe(3);
  expect(() => parseCasManifest(new TextEncoder().encode(JSON.stringify({ ...m, chunkCount: 2 })))).toThrow(/chunkCount/);
  expect(chunkPrefixFromManifestKey('prod/templates/tpl_1/manifest.json')).toBe('prod');
  expect(chunkPrefixFromManifestKey('prod/vms/sbx_1/generations/123-ab/rootfs.manifest')).toBe('prod');
  expect(chunkPrefixFromManifestKey('templates/tpl_1/manifest.json')).toBe('');
  expect(chunkPrefixFromManifestKey('a/b/templates/t/manifest.json')).toBe('a/b');
  expect(chunkKey('prod', s(1))).toBe(`prod/chunks/${s(1).slice(0, 2)}/${s(1)}`);
  expect(commitDir('prod', 'org', 'vol_1', 'vc_1')).toBe('prod/vol/org/vol_1/commits/vc_1/');
  expect(objKey('prod', 'org', 'maps', s(2))).toBe(`prod/vol/org/maps/${s(2).slice(0, 2)}/${s(2)}`);
});

// ---------------------------------------------------------------- seal

const H = 3600_000;
const iso = (h: number) => new Date(Date.UTC(2026, 11, 1) + h * H).toISOString();
const id = (h: number) => iso(h).replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
function run(startH: number, opt: Partial<{ status: RunFile['status']; listH: number; minAgeH: number; zeroGap: boolean; continuous: boolean; dump: [number, number] }> = {}): RunFile {
  const minAgeH = opt.minAgeH ?? 24;
  return {
    tool: 't', version: 1, runId: id(startH), region: 'eu', direction: 'backup', status: opt.status ?? 'complete',
    source: { bucket: 'b', prefix: 'prod', root: '' }, target: { bucket: 'dr', root: 'dr/eu/', versioning: 'Enabled', objectLock: null },
    rules: { file: '', sha256: '', effective: [] },
    ageGate: { minAge: `${minAgeH}h`, minAgeMs: minAgeH * H, cutoff: iso(startH - minAgeH), ledger: { loadedFrom: '', baseRunIdLoaded: null, entriesBefore: 0, entriesAfter: 0, replaced: true } },
    db: opt.dump ? { sidecarKey: '', dumpKey: '', sha256: '', size: 0, compression: '', snapshotBetween: [iso(opt.dump[0]), iso(opt.dump[1])], pgDump: null, server: null, order: 'db-dump-before-sync' } : null,
    sync: { startedAt: iso(startH), listingFinishedAt: iso(startH + (opt.listH ?? 2)), finishedAt: iso(startH + (opt.listH ?? 2)), durationSec: 0, partialPrefixes: [], shards: 1, shardsDone: 1 },
    counts: { byRule: {}, byClass: {} }, failures: { count: 0, samples: [], file: '' }, unreproducible: { count: 0, samples: [] }, warnings: {},
    previousRun: null,
    consistency: { order: '', minAgeHours: minAgeH, intervalHours: 12, listingHours: 2, captureLatencyBoundHours: 38, gcSafetyWindowHours: 48, zeroGap: opt.zeroGap ?? true, ledgerContinuous: opt.continuous ?? true },
    listed: null, retries: null, errors: [],
  };
}

test('seal: a dump is sealed by the first run starting min-age after the first run after it', () => {
  // runs every 12 h; dump taken just before the run at 48 h
  const runs = [0, 12, 24, 36].map((h) => run(h));
  const point = run(48, { dump: [47, 47.5] });
  expect(evaluateSeal(point, runs).state).toBe('pending');
  const r60 = run(60), r72 = run(72);
  expect(evaluateSeal(point, [...runs, r60]).state).toBe('pending');
  const res = evaluateSeal(point, [...runs, r60, r72]);
  expect(res).toMatchObject({ state: 'sealed', sealedBy: id(72), firstRunAfterDump: id(48) });
});

test('seal: a failed or discontinuous run after the dump breaks it; a gap-prone window is flagged', () => {
  const before = [0, 12, 24, 36].map((h) => run(h));
  const point = run(48, { dump: [47, 47.5] });
  expect(evaluateSeal(point, [...before, run(60, { status: 'aborted' }), run(72)]).state).toBe('broken');
  expect(evaluateSeal(point, [...before, run(60, { continuous: false }), run(72)]).state).toBe('broken');
  const gappy = evaluateSeal(point, [...before.map((r, i) => (i === 3 ? run(36, { zeroGap: false }) : r)), run(60), run(72)]);
  expect(gappy.state).toBe('sealed-gap-risk');
  // No complete run in the 24 h before the dump: old objects may have been missed.
  const late = evaluateSeal(point, [run(0), run(48 + 0, { dump: [47, 47.5] }), run(60), run(72)]);
  expect(late.state).toBe('sealed-gap-risk');
  expect(evaluateSeal(run(48), []).state).toBe('no-dump');
  // min-age 0: the first run after the dump seals it
  expect(evaluateSeal(run(48, { dump: [47, 47.5], minAgeH: 0 }), [36, 40, 44].map((h) => run(h, { minAgeH: 0 }))).sealedBy).toBe(id(48));
});
