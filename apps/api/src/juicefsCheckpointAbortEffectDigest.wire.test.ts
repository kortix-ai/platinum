import { expect, test } from 'bun:test';
import { GO_WIRE_EMITTER_AVAILABLE } from './test/goWireArtifact';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { juicefsCheckpointAbortEffectDigest } from './juicefsRuntimeRecoveryWire';

const hostAgent = join(process.env.PT_RUNTIME_RECOVERY_HOST_ROOT ?? resolve(import.meta.dir, '../../..'), 'hosts/host-agent');

test.skipIf(!GO_WIRE_EMITTER_AVAILABLE)('Go and Bun produce the exact checkpoint-abort-effect-v1 digest', () => {
  const supplied = process.env.PT_CHECKPOINT_ABORT_EFFECT_DIGEST_WIRE_ARTIFACT;
  const dir = supplied ? '' : mkdtempSync(join(tmpdir(), 'platinum-checkpoint-abort-effect-wire-'));
  try {
    if (!supplied) {
      const result = Bun.spawnSync(['go', 'test', './cmd/host-agent', '-run', '^TestJuiceFSCheckpointAbortEffectDigestWireFixture$', '-count=1'], {
        cwd: hostAgent,
        env: { ...process.env, PT_CHECKPOINT_ABORT_EFFECT_DIGEST_WIRE_DIR: dir },
      });
      expect(result.exitCode, new TextDecoder().decode(result.stderr)).toBe(0);
    }
    const artifact = (supplied ? JSON.parse(supplied) : JSON.parse(readFileSync(join(dir, 'checkpoint-abort-effect-digest.json'), 'utf8'))) as {
      parts: string[]; canonical: string; digest: string;
    };
    const canonical = JSON.stringify(artifact.parts);
    expect(artifact.canonical).toBe(canonical);
    expect(artifact.parts).toEqual(['platinum-checkpoint-abort-effect-v1', artifact.parts[1], artifact.parts[2], artifact.parts[3], artifact.parts[4]]);
    expect(artifact.digest).toBe(juicefsCheckpointAbortEffectDigest({ frozenAggregateDigest: artifact.parts[1], perHostProofDigest: artifact.parts[2],
      checkpointFingerprint: artifact.parts[3], operationId: artifact.parts[4] }));
    expect(artifact.digest).toBe(createHash('sha256').update(new TextEncoder().encode(canonical)).digest('hex'));
    expect(artifact.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(() => juicefsCheckpointAbortEffectDigest({ frozenAggregateDigest: 'f'.repeat(64), perHostProofDigest: 'e'.repeat(64), checkpointFingerprint: 'd'.repeat(64), operationId: 'bad id' })).toThrow();
    for (const field of ['frozenAggregateDigest', 'perHostProofDigest', 'checkpointFingerprint'] as const) {
      const input = { frozenAggregateDigest: 'f'.repeat(64), perHostProofDigest: 'e'.repeat(64), checkpointFingerprint: 'd'.repeat(64), operationId: 'valid-id' };
      input[field] += '\n';
      expect(() => juicefsCheckpointAbortEffectDigest(input)).toThrow();
    }
    expect(() => juicefsCheckpointAbortEffectDigest({ frozenAggregateDigest: 'f'.repeat(64), perHostProofDigest: 'e'.repeat(64), checkpointFingerprint: 'd'.repeat(64), operationId: 'valid-id\r\n' })).toThrow();
    expect(() => juicefsCheckpointAbortEffectDigest({ frozenAggregateDigest: 'f'.repeat(64), perHostProofDigest: 'e'.repeat(64), checkpointFingerprint: 'd'.repeat(64), operationId: '-leading' })).toThrow();
    expect(() => juicefsCheckpointAbortEffectDigest({ frozenAggregateDigest: 'f'.repeat(64), perHostProofDigest: 'e'.repeat(64), checkpointFingerprint: 'd'.repeat(64), operationId: 'a'.repeat(129) })).toThrow();
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);
