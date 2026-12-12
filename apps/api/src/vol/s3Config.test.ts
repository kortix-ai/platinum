import { expect, test } from 'bun:test';
import { S3ConfigError, contentTypeAllowed, corsFromXml, corsRuleFor, corsToXml, lifecycleFromXml, lifecycleToXml, parseS3Config, withSection } from './s3Config';

test('a configuration is validated whole: unknown fields, bad methods, empty actions and bad types are refused', () => {
  expect(parseS3Config(null)).toBeNull();
  expect(parseS3Config({})).toBeNull();
  expect(parseS3Config({ cors: [] })).toBeNull();
  for (const bad of [
    { nope: 1 },
    { cors: [{ allowed_origins: ['*'], allowed_methods: ['PATCH'] }] },
    { cors: [{ allowed_origins: ['https://*.*.x'], allowed_methods: ['GET'] }] },
    { lifecycle: [{ prefix: 'a/' }] },
    { lifecycle: [{ prefix: 'a/', expiration_days: 0 }] },
    { upload: { max_object_bytes: -1 } },
    { upload: { content_types: ['text'] } },
    { public_read: 'yes' },
  ]) expect(() => parseS3Config(bad)).toThrow(S3ConfigError);
  expect(parseS3Config({ lifecycle: [{ prefix: 'tmp/', expiration_days: 30 }], upload: { content_types: ['Image/*'] } }))
    .toEqual({ lifecycle: [{ enabled: true, prefix: 'tmp/', expiration_days: 30 }], upload: { content_types: ['image/*'] } });
  expect(parseS3Config({ public_read: true })).toEqual({ public_read: true });
  expect(parseS3Config({ public_read: false })).toBeNull();
  expect(withSection({ cors: [{ allowed_origins: ['*'], allowed_methods: ['GET'] }] }, 'cors', null)).toBeNull();
});

test('CORS rules match an origin (one wildcard), a method and the asked headers, as S3 picks the first rule', () => {
  const rules = parseS3Config({ cors: [
    { allowed_origins: ['https://app.example'], allowed_methods: ['GET'] },
    { allowed_origins: ['https://*.example'], allowed_methods: ['PUT'], allowed_headers: ['content-type', 'x-amz-*'] },
  ] })!.cors!;
  expect(corsRuleFor(rules, 'https://app.example', 'GET')).toBe(rules[0]!);
  expect(corsRuleFor(rules, 'https://a.example', 'PUT', ['content-type', 'x-amz-date'])).toBe(rules[1]!);
  expect(corsRuleFor(rules, 'https://a.example', 'PUT', ['authorization'])).toBeNull();
  expect(corsRuleFor(rules, 'https://a.example.evil', 'PUT')).toBeNull();
  expect(corsRuleFor(rules, 'https://app.example', 'DELETE')).toBeNull();
});

test('S3 XML round-trips; what is not served (a Date, transitions) is refused, not ignored', () => {
  const cors = corsFromXml('<CORSConfiguration><CORSRule><AllowedOrigin>*</AllowedOrigin><AllowedMethod>GET</AllowedMethod><MaxAgeSeconds>30</MaxAgeSeconds></CORSRule></CORSConfiguration>');
  expect(corsFromXml(corsToXml(cors))).toEqual(cors);
  const lc = lifecycleFromXml('<LifecycleConfiguration><Rule><ID>a</ID><Filter><Prefix>tmp/</Prefix></Filter><Status>Enabled</Status><Expiration><Days>30</Days></Expiration></Rule><Rule><Prefix>old/</Prefix><Status>Disabled</Status><AbortIncompleteMultipartUpload><DaysAfterInitiation>2</DaysAfterInitiation></AbortIncompleteMultipartUpload></Rule></LifecycleConfiguration>');
  expect(lc).toEqual([{ id: 'a', enabled: true, prefix: 'tmp/', expiration_days: 30 }, { enabled: false, prefix: 'old/', abort_incomplete_multipart_upload_days: 2 }]);
  expect(lifecycleFromXml(lifecycleToXml(lc))).toEqual(lc);
  expect(() => lifecycleFromXml('<LifecycleConfiguration><Rule><Status>Enabled</Status><Transition><Days>1</Days></Transition></Rule></LifecycleConfiguration>')).toThrow(/not served/);
  expect(() => lifecycleFromXml('<LifecycleConfiguration><Rule><Status>Enabled</Status><Expiration><Date>2030-01-01</Date></Expiration></Rule></LifecycleConfiguration>')).toThrow(/Date/);
});

test('Content-Type limits: exact, type/*, */*, parameters ignored; no type is refused when a list is set', () => {
  expect(contentTypeAllowed(undefined, null)).toBe(true);
  expect(contentTypeAllowed(['image/*'], 'image/png; q=1')).toBe(true);
  expect(contentTypeAllowed(['application/pdf'], 'application/pdfx')).toBe(false);
  expect(contentTypeAllowed(['*/*'], 'text/html')).toBe(true);
  expect(contentTypeAllowed(['image/*'], null)).toBe(false);
});

test('mapped keys must be exceptional, bounded, unambiguous leaves', () => {
  const wide = '界'.repeat(86);
  const valid = { mapped_keys: ['a/', 'b/' + wide, 'x'.repeat(1024)] };
  expect(parseS3Config(valid)).toEqual(valid);
  for (const keys of [['a'], ['a/', 'a/'], ['../x/'], ['/'], ['//'], ['a//b/'], ['lost+found/'],
    ['x'.repeat(1025)], [wide + '/a/'], ['a\0/'], ['\ud800/'], Array.from({ length: 17 }, (_, i) => i + '/')]) {
    expect(() => parseS3Config({ mapped_keys: keys })).toThrow(S3ConfigError);
  }
});
