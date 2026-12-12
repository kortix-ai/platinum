import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeMediaTypes } from '../lib/openapi-media';

test('an unrenderable body type (application/zstd) becomes octet-stream with its real type noted; renderable ones stay', () => {
  const spec = {
    paths: {
      '/v1/browsers/profiles/{id}/archive': {
        put: { requestBody: { content: { 'application/zstd': { schema: { description: 'A profile archive.' } } } }, responses: { '200': { content: { 'application/json': { schema: { type: 'object' } } } } } },
        get: { responses: { '200': { content: { 'application/zstd': {}, 'application/json': {} } } } },
      },
      '/v1/sandboxes/{id}/files': { put: { requestBody: { content: { 'application/octet-stream': {}, 'text/plain; charset=utf-8': {}, 'application/problem+json': {} } } } },
    },
  } as any;
  assert.equal(normalizeMediaTypes(spec), 2);
  const put = spec.paths['/v1/browsers/profiles/{id}/archive'].put;
  assert.deepEqual(Object.keys(put.requestBody.content), ['application/octet-stream']);
  assert.equal(put.requestBody.content['application/octet-stream'].schema.description, 'A profile archive. Sent as application/zstd.');
  assert.equal(put.requestBody.content['application/octet-stream'].schema.format, 'binary');
  assert.deepEqual(Object.keys(spec.paths['/v1/browsers/profiles/{id}/archive'].get.responses['200'].content).sort(), ['application/json', 'application/octet-stream']);
  assert.deepEqual(Object.keys(spec.paths['/v1/sandboxes/{id}/files'].put.requestBody.content), ['application/octet-stream', 'text/plain; charset=utf-8', 'application/problem+json']);
});
