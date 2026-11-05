// Volume format selection and mount policy for format 3 (packed blocks). No
// Postgres: loadConfig() is fed in-memory app_config rows.
import { test, expect, describe, mock, beforeAll, afterAll } from 'bun:test';

let cfgRows: Array<{ key: string; value: unknown }> = [];
mock.module('../db/client', () => {
  const chain: any = { from() { return Promise.resolve(cfgRows); } };
  return { db: { select: () => chain, execute: async () => [] }, sql: (s: any) => s, url: '' };
});

const { volumeFormat, newVolumeFormat, VOL_FORMAT_PACKED } = await import('./service');
const { mountPolicy } = await import('./mounts');
const { loadConfig, K } = await import('../config');

// Volumes v1 must be on for the org before volChunked is consulted.
const VOLS_ON = (): Array<{ key: string; value: unknown }> => [{ key: K.VOLUMES_ENABLED, value: true }, { key: K.VOL_V1_ENABLED, value: true }];
async function seed(rows: Array<{ key: string; value: unknown }>) { cfgRows = [...VOLS_ON(), ...rows]; await loadConfig(); }
const ORG = 'org_fmt3';
const ov = (volChunked?: unknown) => seed([{ key: K.ORG_OVERRIDES, value: { [ORG]: volChunked === undefined ? {} : { volChunked } } }]);

beforeAll(async () => { await seed([]); });
afterAll(async () => { cfgRows = []; await loadConfig(); });

describe('volumeFormat', () => {
  test('maps vol_format to 1, 2 or 3', () => {
    expect(VOL_FORMAT_PACKED).toBe(3);
    expect(volumeFormat({})).toBe(1);
    expect(volumeFormat({ volFormat: null })).toBe(1);
    expect(volumeFormat({ volFormat: 1 })).toBe(1);
    expect(volumeFormat({ volFormat: 2 })).toBe(2);
    expect(volumeFormat({ volFormat: 3 })).toBe(3);
    expect(volumeFormat({ volFormat: 7 })).toBe(3);
  });
});

describe('newVolumeFormat', () => {
  test('override 3 -> 3, true -> 2, false -> 1, absent -> flag (off: 1)', async () => {
    await ov(3); expect(newVolumeFormat(ORG)).toBe(3);
    await ov(true); expect(newVolumeFormat(ORG)).toBe(2);
    await ov(false); expect(newVolumeFormat(ORG)).toBe(1);
    await ov(); expect(newVolumeFormat(ORG)).toBe(1);
    await seed([]); expect(newVolumeFormat(ORG)).toBe(1);
  });
  test('a format 3 override still needs volumes v1 for the org', async () => {
    await seed([{ key: K.ORG_OVERRIDES, value: { [ORG]: { volChunked: 3, volV1: false } } }]);
    expect(newVolumeFormat(ORG)).toBe(1);
  });
  test('other orgs are unaffected; override beats the global flag only when set', async () => {
    await seed([{ key: K.ORG_OVERRIDES, value: { [ORG]: { volChunked: 3 } } }]);
    expect(newVolumeFormat('org_other')).toBe(1);
    await seed([{ key: K.VOL_CHUNKED, value: true }, { key: K.ORG_OVERRIDES, value: { [ORG]: { volChunked: false } } }]);
    expect(newVolumeFormat(ORG)).toBe(1);
    expect(newVolumeFormat('org_other')).toBe(2);
    await seed([{ key: K.VOL_CHUNKED, value: true }, { key: K.ORG_OVERRIDES, value: { [ORG]: { volChunked: 3 } } }]);
    expect(newVolumeFormat(ORG)).toBe(3);
    await seed([{ key: K.VOL_CHUNKED, value: true }]);
    expect(newVolumeFormat(ORG)).toBe(2);
  });
});

describe('mountPolicy and format 3', () => {
  test('a format 3 data volume is told format 3, no write-behind, no fast ack', async () => {
    await seed([]);
    const p = mountPolicy(ORG, 12, false, 3);
    expect(p.format).toBe(3);
    expect(p.writeBehind).toBe(false);
    expect(p.fastAck).toBe(false);
  });
  test('fast ack follows the operator flag and the L2 for format 2, never for format 3', async () => {
    await seed([{ key: K.VOL_L2_ENABLED, value: true }, { key: K.VOL_FAST_COMMIT_ACK, value: true }]);
    const f2 = mountPolicy(ORG, 12, false, 2);
    expect(f2.format).toBe(2);
    expect(f2.fastAck).toBe(true);
    expect(f2.writeBehind).toBe(false);
    expect(mountPolicy(ORG, 12, false, 1).fastAck).toBe(true);
    expect(mountPolicy(ORG, 12, false, 3).fastAck).toBe(false);
    await seed([{ key: K.VOL_FAST_COMMIT_ACK, value: true }]);
    expect(mountPolicy(ORG, 12, false, 2).fastAck).toBe(false);
    await seed([]);
  });
  test('format 2 stays 2; a root disk gets no format', async () => {
    await seed([]);
    expect(mountPolicy(ORG, 12, false, 2).format).toBe(2);
    expect(mountPolicy(ORG, 12, true, 3).format).toBeUndefined();
    expect(mountPolicy(ORG, 12, true, 2).format).toBeUndefined();
    expect(mountPolicy(ORG, 12, false, 1).format).toBeUndefined();
  });
  test('asyncIndex goes to a single-writer mount with no format, never format 2 or 3', async () => {
    await seed([{ key: K.ORG_OVERRIDES, value: { [ORG]: { volAsyncIndex: true } } }]);
    // A root disk is a single writer.
    expect(mountPolicy(ORG, 12, true, 3).asyncIndex).toBe(true);
    expect(mountPolicy(ORG, 12, true, 1).asyncIndex).toBe(true);
    for (const f of [2, 3]) expect(mountPolicy(ORG, 12, false, f).asyncIndex).toBeUndefined();
  });
});
