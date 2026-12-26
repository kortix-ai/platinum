import { describe, expect, test } from 'bun:test';
import { init, sign, verifySnapshotRow } from './snapshotSig';

describe('snapshotSig.verifySnapshotRow', () => {
  test('verifies valid signed snapshot row and rejects tampered or unsigned when required', () => {
    const prevProd = process.env.PT_PRODUCTION;
    const prevReq = process.env.PT_SIG_REQUIRED;
    try {
      process.env.PT_PRODUCTION = '0';
      init();
      const ts = Math.floor(Date.now() / 1000);
      const env = sign({
        v: 1,
        sandbox_id: 'sbx_test1',
        snapshot_id: 'snap_test1',
        manifest_hash: 'a'.repeat(64),
        size_bytes: 4096,
        ts,
      });

      process.env.PT_SIG_REQUIRED = '1';
      const ok = verifySnapshotRow({
        id: 'snap_test1',
        sandboxId: 'sbx_test1',
        sizeBytes: 4096,
        manifestSignature: JSON.stringify(env),
      }, 'sbx_test1', 'clone');
      expect(ok.ok).toBe(true);
      if (ok.ok) expect(ok.manifestHash).toBe('a'.repeat(64));

      // Unsigned snapshot refused when PT_SIG_REQUIRED=1
      const unsigned = verifySnapshotRow({
        id: 'snap_test2',
        sandboxId: 'sbx_test1',
        sizeBytes: 4096,
        manifestSignature: 'unsigned-v1',
      }, 'sbx_test1', 'clone');
      expect(unsigned.ok).toBe(false);

      // Tampered size_bytes refused
      const tamperedSize = verifySnapshotRow({
        id: 'snap_test1',
        sandboxId: 'sbx_test1',
        sizeBytes: 999999,
        manifestSignature: JSON.stringify(env),
      }, 'sbx_test1', 'clone');
      expect(tamperedSize.ok).toBe(false);

      // Wrong sandbox_id refused (cross-sandbox replay)
      const wrongSandbox = verifySnapshotRow({
        id: 'snap_test1',
        sandboxId: 'sbx_other',
        sizeBytes: 4096,
        manifestSignature: JSON.stringify(env),
      }, 'sbx_other', 'clone');
      expect(wrongSandbox.ok).toBe(false);
    } finally {
      if (prevProd === undefined) delete process.env.PT_PRODUCTION;
      else process.env.PT_PRODUCTION = prevProd;
      if (prevReq === undefined) delete process.env.PT_SIG_REQUIRED;
      else process.env.PT_SIG_REQUIRED = prevReq;
    }
  });

  test('init fails closed when PT_PRODUCTION=1 and PT_SIG_PRIVATE_KEY is unset', () => {
    const prevProd = process.env.PT_PRODUCTION;
    const prevKey = process.env.PT_SIG_PRIVATE_KEY;
    const prevBreak = process.env.PT_SIG_ALLOW_EPHEMERAL;
    try {
      process.env.PT_PRODUCTION = '1';
      delete process.env.PT_SIG_PRIVATE_KEY;
      delete process.env.PT_SIG_ALLOW_EPHEMERAL;
      expect(() => init()).toThrow(/PT_SIG_PRIVATE_KEY is required/);
    } finally {
      if (prevProd === undefined) delete process.env.PT_PRODUCTION;
      else process.env.PT_PRODUCTION = prevProd;
      if (prevKey === undefined) delete process.env.PT_SIG_PRIVATE_KEY;
      else process.env.PT_SIG_PRIVATE_KEY = prevKey;
      if (prevBreak === undefined) delete process.env.PT_SIG_ALLOW_EPHEMERAL;
      else process.env.PT_SIG_ALLOW_EPHEMERAL = prevBreak;
    }
  });
});
