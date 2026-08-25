import { describe, expect, test } from 'bun:test';
import {
  canonicalSharedVolumeEndpoint,
  configuredSharedVolumeFingerprint,
  hostSupportsSharedVolumeConfig,
  sharedVolumeConfigFingerprintFromCfg,
  sharedVolumeStorageBindingMatches,
} from './sharedVolumeHostCapability';

const cfg = {
  endpoint: 'HTTPS://S3.Example.Test:443/base/',
  region: 'fr-par',
  bucket: 'volume-bucket',
  prefix: '/shared-v1/',
};

describe('Shared Volume host/config fingerprint', () => {
  test('has a cross-language stable vector and canonical endpoint', () => {
    expect(canonicalSharedVolumeEndpoint(cfg.endpoint)).toBe('https://s3.example.test/base');
    expect(sharedVolumeConfigFingerprintFromCfg(cfg)).toBe('2fe13072970a7300bfdd5e28419fe4e9596ea94b5957cb9ef0ef770bc0071bfd');
  });

  test('credentials never influence the fingerprint', () => {
    const base = {
      PT_VOLUME_S3_ENDPOINT: cfg.endpoint,
      PT_VOLUME_S3_REGION: cfg.region,
      PT_VOLUME_S3_BUCKET: cfg.bucket,
      PT_VOLUME_S3_PREFIX: cfg.prefix,
    };
    expect(configuredSharedVolumeFingerprint({ ...base, PT_VOLUME_S3_ACCESS_KEY: 'first', PT_VOLUME_S3_SECRET_KEY: 'one' }))
      .toBe(configuredSharedVolumeFingerprint({ ...base, PT_VOLUME_S3_ACCESS_KEY: 'second', PT_VOLUME_S3_SECRET_KEY: 'two' }));
  });

  test('fails closed on absent, rolled-back, mismatched hosts and volumes', () => {
    const fp = sharedVolumeConfigFingerprintFromCfg(cfg)!;
    expect(hostSupportsSharedVolumeConfig({ sharedVolumeV: 1, sharedVolumeConfigFingerprint: fp }, fp)).toBe(true);
    expect(hostSupportsSharedVolumeConfig({ sharedVolumeV: 0, sharedVolumeConfigFingerprint: fp }, fp)).toBe(false);
    expect(hostSupportsSharedVolumeConfig({ sharedVolumeV: 1, sharedVolumeConfigFingerprint: '0'.repeat(64) }, fp)).toBe(false);
    expect(hostSupportsSharedVolumeConfig({ sharedVolumeV: 1, sharedVolumeConfigFingerprint: fp }, null)).toBe(false);
    expect(sharedVolumeStorageBindingMatches({ storageConfigFingerprint: fp }, fp)).toBe(true);
    expect(sharedVolumeStorageBindingMatches({ storageConfigFingerprint: null }, fp)).toBe(false);
    expect(sharedVolumeStorageBindingMatches({ storageConfigFingerprint: fp }, null)).toBe(false);
  });
});
