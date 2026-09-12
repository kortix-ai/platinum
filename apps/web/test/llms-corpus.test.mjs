import test from 'node:test';
import assert from 'node:assert/strict';
import { getLLMCorpus } from '../lib/llms.ts';

function openapiPage(url, title, bundled) {
  return {
    url,
    data: { title, getSchema: () => ({ bundled }) },
  };
}

test('llms-full keeps every OpenAPI page header while including an identical bundled schema once', async () => {
  const bundled = {
    openapi: '3.1.0',
    paths: {
      '/v1/volumes': { get: { operationId: 'listVolumes' } },
      '/v1/files': { get: { operationId: 'listFiles' } },
    },
  };
  const pages = [
    openapiPage('/docs/api/volumes/list', 'List volumes', bundled),
    openapiPage('/docs/api/files/list', 'List files', bundled),
  ];

  const corpus = await getLLMCorpus(pages);
  const fullSchema = JSON.stringify(bundled, null, 2);

  assert.equal(corpus.split(fullSchema).length - 1, 1);
  assert.match(corpus, /# List volumes\nURL: \/docs\/api\/volumes\/list/);
  assert.match(corpus, /# List files\nURL: \/docs\/api\/files\/list/);
  assert.match(corpus, /complete bundled API schema is included at \/docs\/api\/volumes\/list/);
  // The one retained document still contains both operations represented by the
  // two page headers, rather than trimming the OpenAPI content to fit a limit.
  assert.match(corpus, /listVolumes/);
  assert.match(corpus, /listFiles/);
});

test('llms-full retains each distinct bundled schema and stays below the artifact limit for repeated pages', async () => {
  const repeated = { components: { schemas: { Payload: { type: 'string', description: 'x'.repeat(512 * 1024) } } } };
  const distinct = { components: { schemas: { OtherPayload: { type: 'integer' } } } };
  const pages = [
    ...Array.from({ length: 40 }, (_, index) => openapiPage(`/docs/api/repeated/${index}`, `Repeated ${index}`, repeated)),
    openapiPage('/docs/api/distinct', 'Distinct', distinct),
  ];

  const corpus = await getLLMCorpus(pages);

  assert.equal(corpus.split('"Payload"').length - 1, 1);
  assert.equal(corpus.split('"OtherPayload"').length - 1, 1);
  for (const page of pages) assert.match(corpus, new RegExp(`URL: ${page.url}`));
  assert.ok(
    Buffer.byteLength(corpus) < 19 * 1024 * 1024,
    `deduplicated llms-full corpus unexpectedly exceeds the 19 MiB Vercel artifact limit: ${Buffer.byteLength(corpus)}`,
  );
});
