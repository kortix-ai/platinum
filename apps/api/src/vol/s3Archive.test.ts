// The locked archive's provider choice: the binding file picks a known provider
// and region, a request never does, and anything incomplete is refused.
import { afterAll, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SigV4Request } from '../sigv4';
import { archiveBinding, archiveRequest } from './s3Archive';

const dir = mkdtempSync(join(tmpdir(), 'pt-archive-binding-'));
const file = join(dir, 'binding.json');
const before = process.env.PT_S3_ARCHIVE_FILE;
const realFetch = globalThis.fetch;
afterAll(() => {
  globalThis.fetch = realFetch;
  if (before === undefined) delete process.env.PT_S3_ARCHIVE_FILE; else process.env.PT_S3_ARCHIVE_FILE = before;
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => { process.env.PT_S3_ARCHIVE_FILE = file; globalThis.fetch = realFetch; });

const base = {
  orgId: 'org_1', volumeId: 'vol_1', bucket: 'audit-locked', accessKeyId: 'ak', secretAccessKey: 'sk',
  minRetentionSeconds: 86_400, maxRetentionSeconds: 400 * 86_400, writerKeyId: 'key_w', adminKeyId: 'key_a',
};
const aws = { ...base, region: 'eu-central-1', kmsKeyArn: 'arn:aws:kms:eu-central-1:111122223333:key/12345678-1111-2222-3333-444455556666' };
const scaleway = { ...base, provider: 'scaleway', region: 'nl-ams', kmsKeyId: '7b2d1f5e-6f0c-4c55-9f0e-0f6f3a5c9d11' };
const bind = (b: unknown) => { writeFileSync(file, JSON.stringify(b)); return archiveBinding('org_1', 'audit-locked', 'key_w'); };

test('a binding without a provider stays on AWS, and each provider has one origin per region', async () => {
  const asked: string[] = [];
  globalThis.fetch = (async (r: Request | string | URL) => { asked.push(r instanceof Request ? r.url : String(r)); return new Response(null, { status: 200 }); }) as typeof fetch;
  const sig = { signedHeaders: ['host'], payload: 'UNSIGNED-PAYLOAD' } as unknown as SigV4Request;
  for (const b of [aws, scaleway]) {
    const bound = await bind(b);
    // Neither the host nor a header of the request chooses where it goes.
    const req = new Request('https://s3.evil.example/v1/s3-archive/audit-locked/week', { headers: { 'x-forwarded-host': 's3.evil.example' } });
    expect((await archiveRequest(bound.b, bound.admin, 'week', req, sig, Buffer.alloc(32), async () => {})).status).toBe(200);
  }
  expect(asked).toEqual(['https://s3.eu-central-1.amazonaws.com/audit-locked/week', 'https://s3.nl-ams.scw.cloud/audit-locked/week']);
});

test('an unknown provider, a region it does not have, or a missing or foreign key fails closed', async () => {
  const { kmsKeyId: _, ...noKey } = scaleway;
  for (const b of [
    { ...aws, provider: 'other' },
    { ...aws, region: 'nl-ams' },
    { ...aws, region: 'evil.example/x' },
    { ...aws, kmsKeyId: scaleway.kmsKeyId },
    { ...scaleway, region: 'eu-central-1' },
    { ...scaleway, kmsKeyArn: aws.kmsKeyArn },
    { ...scaleway, kmsKeyId: 'not-a-key' },
    { ...scaleway, providerEncryption: true },
    { ...noKey, providerEncryption: false },
    { ...aws, providerEncryption: true },
    { ...scaleway, endpoint: 'https://s3.evil.example' },
    noKey,
  ]) await expect(bind(b)).rejects.toMatchObject({ status: 503 });
});
