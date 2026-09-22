import { expect, test } from 'bun:test';
import {
  JUICEFS_GIT_WIRE_VERSION,
  JUICEFS_BOOTSTRAP_WIRE_VERSION,
  JUICEFS_SNAPSHOT_WIRE_VERSION,
  JUICEFS_VOLUME_WIRE_VERSION,
  hostSupportsJuicefs,
  hostSupportsJuicefsGit,
  hostSupportsJuicefsBootstrap,
  hostSupportsJuicefsSnapshots,
  juicefsBootstrapConfigFingerprint,
  juicefsConfigFingerprint,
} from './juicefsHostCapability';

const bootstrap = 'a'.repeat(64);
const full = 'b'.repeat(64);
const cpEnv = {
  PT_JUICEFS_ENVIRONMENT: 'development',
  PT_JUICEFS_FILESYSTEM_NAME: 'platinum-dev',
  PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT: bootstrap,
};

test('control-plane uses only a precomputed non-secret bootstrap identity', () => {
  expect(juicefsBootstrapConfigFingerprint(cpEnv)).toBe(bootstrap);
  // Credentials and raw storage coordinates cannot influence the CP-derived
  // value because they are neither parsed nor accepted by this module.
  expect(juicefsBootstrapConfigFingerprint({
    ...cpEnv,
    PT_JUICEFS_META_URL: 'postgres://role:password@metadata/juicefs_dev',
    PT_JUICEFS_META_PASSWORD: 'password', PT_JUICEFS_S3_ACCESS_KEY: 'key',
    PT_JUICEFS_S3_SECRET_KEY: 'secret', PT_JUICEFS_S3_ENDPOINT: 'https://bucket.example',
  })).toBe(bootstrap);
  expect(juicefsBootstrapConfigFingerprint({ ...cpEnv, PT_JUICEFS_ENVIRONMENT: 'production' })).toBe(bootstrap);
  expect(juicefsBootstrapConfigFingerprint({ ...cpEnv, PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT: 'not-a-hash' })).toBeNull();
  expect(juicefsConfigFingerprint({ PT_JUICEFS_CONFIG_FINGERPRINT: full })).toBe(full);
});

test('initial bootstrap has a UUID-optional carrier identity but cannot advertise a mount capability', () => {
  expect(hostSupportsJuicefs({ juicefsVolumeV: JUICEFS_VOLUME_WIRE_VERSION, juicefsConfigFingerprint: null }, null)).toBe(false);
  expect(hostSupportsJuicefsBootstrap({ juicefsBootstrapV: JUICEFS_BOOTSTRAP_WIRE_VERSION, juicefsBootstrapConfigFingerprint: bootstrap }, bootstrap)).toBe(true);
  expect(hostSupportsJuicefsBootstrap({ juicefsBootstrapV: 0, juicefsBootstrapConfigFingerprint: bootstrap }, bootstrap)).toBe(false);
  expect(hostSupportsJuicefsBootstrap({ juicefsBootstrapV: JUICEFS_BOOTSTRAP_WIRE_VERSION, juicefsBootstrapConfigFingerprint: '0'.repeat(64) }, bootstrap)).toBe(false);
});

test('JuiceFS hosts fail closed on stale/rolled-back/mismatched capabilities', () => {
  expect(hostSupportsJuicefs({ juicefsVolumeV: JUICEFS_VOLUME_WIRE_VERSION, juicefsConfigFingerprint: full }, full)).toBe(true);
  expect(hostSupportsJuicefs({ juicefsVolumeV: 0, juicefsConfigFingerprint: full }, full)).toBe(false);
  expect(hostSupportsJuicefs({ juicefsVolumeV: JUICEFS_VOLUME_WIRE_VERSION, juicefsConfigFingerprint: '0'.repeat(64) }, full)).toBe(false);
  expect(hostSupportsJuicefs(undefined, full)).toBe(false);
  expect(hostSupportsJuicefsSnapshots({ juicefsVolumeV: JUICEFS_VOLUME_WIRE_VERSION, juicefsConfigFingerprint: full, juicefsSnapshotV: JUICEFS_SNAPSHOT_WIRE_VERSION }, full)).toBe(true);
  expect(hostSupportsJuicefsSnapshots({ juicefsVolumeV: JUICEFS_VOLUME_WIRE_VERSION, juicefsConfigFingerprint: full, juicefsSnapshotV: 1 }, full)).toBe(false);
  expect(hostSupportsJuicefsGit({ juicefsVolumeV: JUICEFS_VOLUME_WIRE_VERSION, juicefsConfigFingerprint: full, juicefsGitV: JUICEFS_GIT_WIRE_VERSION }, full)).toBe(true);
});
