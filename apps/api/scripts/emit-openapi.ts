// Build the committed codegen spec from the registry — DB-free, boot-independent.
//
// The full /openapi.json (all 143 routes) is a boot artifact (gitignored, served
// live for the docs site) — it can't be regenerated in CI without the DB. The
// SDKs only need typed models for the endpoints they call, and those come
// entirely from ./openapi/registry (committed). So this emits a small, self-
// contained OpenAPI 3.1 doc from the registry alone — the source of truth for
// `openapi-typescript` (TS types) and `datamodel-code-generator` (Python models).
//
//   bun apps/api/scripts/emit-openapi.ts            # write apps/api/openapi.codegen.json
//   bun apps/api/scripts/emit-openapi.ts --check    # fail if it would change (CI)
import {
  COMPONENTS,
  QUERY_PARAMS,
  REQUEST_BODIES,
  REQUEST_MEDIA_TYPES,
  RESPONSES,
  RESPONSE_ALSO,
  RESPONSE_MEDIA_TYPES,
  HEADER_PARAMS,
} from '../src/openapi/registry';
import { DEPRECATED_VOLUME_OPERATIONS } from '../src/vol/publicApi';

const OUT = new URL('../openapi.codegen.json', import.meta.url).pathname;
const check = process.argv.includes('--check');

const pathParams = (p: string) =>
  [...p.matchAll(/\{(\w+)\}/g)].map((m) => ({ name: m[1], in: 'path', required: true, schema: { type: 'string' } }));

const opId = (method: string, path: string) => {
  const words = path.replace(/[{}]/g, '').split('/').filter(Boolean);
  const camel = words.map((w, i) => (i === 0 ? w : w[0].toUpperCase() + w.slice(1))).join('').replace(/[^a-zA-Z0-9]/g, '');
  return method.toLowerCase() + (camel ? camel[0].toUpperCase() + camel.slice(1) : 'Root');
};

// Every op mentioned by any registry map.
const keys = [...new Set([
  ...Object.keys(REQUEST_BODIES),
  ...Object.keys(REQUEST_MEDIA_TYPES),
  ...Object.keys(RESPONSES),
  ...Object.keys(RESPONSE_MEDIA_TYPES),
  ...Object.keys(QUERY_PARAMS),
  ...Object.keys(HEADER_PARAMS),
])].sort();

const paths: Record<string, Record<string, unknown>> = {};
for (const key of keys) {
  const [method, path] = key.split(' ');
  const m = method.toLowerCase();
  const secured = path.startsWith('/v1') || path.startsWith('/internal');

  const responses: Record<string, unknown> = {};
  const registered = RESPONSES[key];
  if (registered) {
    for (const [status, schema] of Object.entries(registered)) {
      const mediaType = RESPONSE_MEDIA_TYPES[key]?.[status] ?? 'application/json';
      const also = RESPONSE_ALSO[key]?.[status];
      responses[status] = { description: 'OK', ...(also ? { headers: also.headers } : {}), content: { [mediaType]: { schema }, ...also?.content } };
    }
  } else {
    responses['200'] = { description: 'OK' };
  }
  if (secured) responses['401'] = { description: 'Unauthorized' };

  const parameters = [...pathParams(path), ...(QUERY_PARAMS[key] ?? []), ...(HEADER_PARAMS[key] ?? [])];
  const body = REQUEST_BODIES[key];

  (paths[path] ??= {})[m] = {
    operationId: opId(method, path),
    ...(DEPRECATED_VOLUME_OPERATIONS[key] ? { deprecated: true, description: `Deprecated. Use instead: ${DEPRECATED_VOLUME_OPERATIONS[key]}.` } : {}),
    ...(parameters.length ? { parameters } : {}),
    ...(body ? { requestBody: { content: { [REQUEST_MEDIA_TYPES[key] ?? 'application/json']: { schema: body } } } } : {}),
    ...(secured ? { security: [{ bearerAuth: [] }] } : {}),
    responses,
  };
}

const spec = {
  openapi: '3.1.0',
  info: { title: 'Platinum API (codegen surface)', version: '0.1.0' },
  security: [{ bearerAuth: [] }],
  components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } }, schemas: COMPONENTS },
  paths,
};

const out = JSON.stringify(spec, null, 2) + '\n';
if (check) {
  const cur = await Bun.file(OUT).text().catch(() => '');
  if (cur !== out) { console.error('::error::openapi.codegen.json stale — run `bun apps/api/scripts/emit-openapi.ts` and commit'); process.exit(1); }
  console.log('openapi.codegen.json up to date ✓');
} else {
  await Bun.write(OUT, out);
  console.log(`wrote openapi.codegen.json — ${keys.length} operations, ${Object.keys(COMPONENTS).length} components`);
}
