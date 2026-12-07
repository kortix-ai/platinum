// The SDK's runner, TTL and OIDC rules against the control plane's OpenAPI
// (apps/api/openapi.codegen.json, generated from apps/api/src/openapi/registry.ts).
// The SDK checks sizes, images, cache tags, cache counts, size_gb and
// ttl_seconds before it sends a create, so each of its limits must be the
// server's: a stricter one refuses a valid request, a looser one lets through a
// request the server then refuses with a less specific error. When the
// registry changes a limit, this file fails until the SDK follows it.
import { describe, test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  RUNNER_SIZES, RUNNER_IMAGES, TTL_MIN_SECONDS, TTL_MAX_SECONDS, RUNNER_DEFAULT_TTL_SECONDS,
  CACHE_TAG_PATTERN, MAX_CACHES_PER_RUNNER, CACHE_SIZE_GB_MAX, RUNNER_FINISH_OUTCOMES,
} from '../src/index.js';

const spec = JSON.parse(readFileSync(join(import.meta.dir, '../../../apps/api/openapi.codegen.json'), 'utf8'));
const schemas = spec.components.schemas;
const body = (path: string, method: string) => spec.paths[path][method].requestBody.content['application/json'].schema;

describe('runner create limits are the server\'s', () => {
  test('sizes, images and the default ttl', () => {
    expect([...RUNNER_SIZES]).toEqual(schemas.RunnerSpec.properties.size.enum);
    expect([...RUNNER_IMAGES]).toEqual(schemas.RunnerSpec.properties.image.enum);
    expect(RUNNER_DEFAULT_TTL_SECONDS).toBe(schemas.RunnerSpec.properties.ttl_seconds.default);
  });

  test('ttl_seconds bounds, on the runner block, the sandbox create and the PATCH', () => {
    for (const t of [
      schemas.RunnerSpec.properties.ttl_seconds,
      body('/v1/sandboxes', 'post').properties.ttl_seconds,
      body('/v1/sandboxes/{id}', 'patch').properties.ttl_seconds,
    ]) {
      expect([t.minimum, t.maximum]).toEqual([TTL_MIN_SECONDS, TTL_MAX_SECONDS]);
    }
  });

  test('cache tag pattern, caches per runner and size_gb ceiling', () => {
    expect(CACHE_TAG_PATTERN.source).toBe(schemas.RunnerCacheRequest.properties.tag.pattern);
    expect(MAX_CACHES_PER_RUNNER).toBe(schemas.RunnerSpec.properties.caches.maxItems);
    expect(CACHE_SIZE_GB_MAX).toBe(schemas.RunnerCacheRequest.properties.size_gb.maximum);
    expect(schemas.RunnerCacheRequest.properties.size_gb.minimum).toBe(1);
  });
});

describe('answers the SDK reads are shaped as the server sends them', () => {
  test('a finish reports each cache\'s outcome', () => {
    const item = schemas.RunnerFinished.properties.caches.items;
    expect([...RUNNER_FINISH_OUTCOMES]).toEqual(item.properties.outcome.enum);
    expect(Object.keys(item.properties)).toEqual(expect.arrayContaining(['tag', 'path', 'fork_volume_id', 'outcome', 'reason']));
    expect(schemas.RunnerFinished.required).toEqual(expect.arrayContaining(['id', 'success', 'deleted', 'caches']));
  });

  test('a runner cache\'s volume_id is null on first use', () => {
    expect(schemas.RunnerCache.properties.volume_id.type).toEqual(['string', 'null']);
  });

  test('the OIDC exchange takes org_id, and answers key_id and trust_id', () => {
    expect(Object.keys(body('/v1/auth/oidc/exchange', 'post').properties).sort()).toEqual(['org_id', 'token']);
    const ok = spec.paths['/v1/auth/oidc/exchange'].post.responses['200'].content['application/json'].schema;
    expect(ok.required.sort()).toEqual(['api_key', 'expires_at', 'key_id', 'org_id', 'scopes', 'trust_id']);
  });

  test('a sandbox\'s deadline is expires_at (snake case) on its state', () => {
    expect(Object.keys(schemas.SandboxState.properties)).toContain('expires_at');
    expect(Object.keys(schemas.SandboxState.properties)).not.toContain('expiresAt');
  });
});
