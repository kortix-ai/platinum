import { describe, expect, test } from 'bun:test';
import { TEMPLATE_IMAGE_MAX, publicSnapshot, publicTemplate } from './publicShape';

const tpl = {
  id: 'tpl_1', name: 'web', image: 'ubuntu:24.04', defaultCpu: 1, state: 'ready',
  kernelPath: '/var/platinum/data/templates/_kernel/vmlinux',
  rootfsPath: '/var/platinum/data/templates/org__web/rootfs.ext4',
  hostId: 'host_1', manifestS3Key: 'prod/templates/tpl_1/manifest.json',
  manifestS3Bucket: 'bucket', manifestSha256: 'ab', chunkSize: 1, chunkCount: 2,
};

describe('customer view of fleet rows', () => {
  test('a tenant never sees host paths, the build host or object-store keys', () => {
    const t = publicTemplate({ role: 'org' } as any, tpl);
    expect(JSON.stringify(t)).not.toMatch(/\/var\/platinum|host_1|manifest|bucket/);
    expect(t).toMatchObject({ id: 'tpl_1', name: 'web', image: 'ubuntu:24.04', defaultCpu: 1, state: 'ready' });
    const s = publicSnapshot({ role: 'org' } as any, { id: 'snap_1', sizeBytes: 5, manifestKey: 'k', manifestSignature: 'sig' });
    expect(s as Record<string, unknown>).toEqual({ id: 'snap_1', sizeBytes: 5 });
  });
  test('an operator keeps the full row', () => {
    expect(publicTemplate({ role: 'admin' } as any, tpl)).toEqual(tpl);
  });
  test('the build log of an app\'s template is shown to nobody; any other template keeps its own', () => {
    for (const role of ['org', 'admin']) {
      expect(publicTemplate({ role } as any, { ...tpl, appId: 'app_1', buildLogs: 'TOKEN=s3cret' }).buildLogs as unknown).toBeNull();
      expect(publicTemplate({ role } as any, { ...tpl, appId: null, buildLogs: 'step 1' }).buildLogs).toBe('step 1');
      expect(publicTemplate({ role } as any, { ...tpl, appId: 'app_1' })).not.toHaveProperty('buildLogs');
    }
  });
  test('the repository a template was built from is shown without a credential, also when it was cut short', () => {
    const image = (v: string) => publicTemplate({ role: 'admin' } as any, { ...tpl, image: v }).image;
    expect(image('git:https://github.com/a/b')).toBe('git:https://github.com/a/b');
    expect(image('git:https://bob:pw@github.com/a/b?private_token=x#y')).toBe('git:https://github.com/a/b');
    const long = `git:https://bob:${'s3cret'.repeat(60)}@github.com/a/b`;
    expect(image(long.slice(0, TEMPLATE_IMAGE_MAX))).toBe('git:https://');
    expect(image('docker.io/library/web@sha256:ab')).toBe('docker.io/library/web@sha256:ab');
  });
  test('a template says whether it is global (no owning org)', () => {
    for (const role of ['org', 'admin']) {
      expect(publicTemplate({ role } as any, { ...tpl, orgId: null }).global).toBe(true);
      expect(publicTemplate({ role } as any, { ...tpl, orgId: 'org_1' }).global).toBe(false);
    }
  });
});
