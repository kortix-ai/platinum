// An S3 object is never a page on the API's origin (api/volumeS3.ts
// guardObjectHeaders). Before the guard a key ending in .html, or a presigned
// URL carrying response-content-type=text/html, came back as text/html on
// api.<domain> (and on the dashboard origin through its /v1 rewrite), so a
// tenant's script ran with the visitor's session.
import { expect, test } from 'bun:test';
import { guardObjectHeaders, passiveContentType, S3_RESPONSE_GUARD } from './volumeS3';

const served = (h: Record<string, string>) => guardObjectHeaders({ ...h });

test('an active type is an attachment under a CSP sandbox, whatever the request asked for', () => {
  for (const t of ['text/html;charset=utf-8', 'text/html', 'TEXT/HTML', 'image/svg+xml', 'application/xhtml+xml', 'text/xml',
    'application/xml', 'text/javascript', 'application/javascript', 'text/xsl', 'multipart/x-mixed-replace', 'text/css', '', 'nonsense']) {
    const h = served({ 'content-type': t });
    expect(h['content-disposition'], t).toBe('attachment');
    expect(h['content-security-policy'], t).toContain('sandbox');
    expect(h['x-content-type-options'], t).toBe('nosniff');
  }
  // response-content-disposition=inline cannot bring the page back.
  expect(served({ 'content-type': 'text/html', 'content-disposition': 'inline' })['content-disposition']).toBe('attachment');
  expect(served({ 'content-type': 'text/html', 'content-disposition': 'inline; filename="x.html"' })['content-disposition']).toBe('attachment');
  // An attachment the caller named keeps its filename.
  expect(served({ 'content-type': 'text/html', 'content-disposition': 'attachment; filename="r.html"' })['content-disposition'])
    .toBe('attachment; filename="r.html"');
});

test('a passive type keeps its disposition and still carries the sandbox', () => {
  for (const t of ['text/plain;charset=utf-8', 'application/json', 'image/png', 'image/jpeg', 'video/mp4', 'audio/mpeg',
    'application/octet-stream', 'application/pdf', 'application/zip', 'font/woff2', 'text/csv', 'application/x-directory']) {
    expect(passiveContentType(t), t).toBe(true);
    const h = served({ 'content-type': t });
    expect(h['content-disposition'], t).toBeUndefined();
    expect(h['content-security-policy'], t).toBe(S3_RESPONSE_GUARD['content-security-policy']!);
  }
  expect(served({ 'content-type': 'image/png', 'content-disposition': 'inline' })['content-disposition']).toBe('inline');
});

test('the type guess for a key is what the guard sees (Bun names .html and .svg as active types)', () => {
  expect(passiveContentType(Bun.file('x.html').type)).toBe(false);
  expect(passiveContentType(Bun.file('x.svg').type)).toBe(false);
  expect(passiveContentType(Bun.file('x.xhtml').type)).toBe(false);
  expect(passiveContentType(Bun.file('x.txt').type)).toBe(true);
});
