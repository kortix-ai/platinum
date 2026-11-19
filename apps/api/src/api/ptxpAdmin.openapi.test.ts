// The PTXP internal-beta switch never reaches the public OpenAPI. /openapi.json
// is generated from the live routes (openapi/generate.ts), /internal/admin
// included, so server.ts must hide PTXP_ADMIN_PATH — unconditionally.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import { generateOpenApi } from '../openapi/generate';
import { PTXP_ADMIN_PATH, ptxpAdminRoute } from './ptxpAdmin';

function spec(hidden: string[]) {
  const app = new Hono();
  app.route(PTXP_ADMIN_PATH, ptxpAdminRoute);
  app.get('/internal/admin/other.json', (c) => c.json({}));
  return JSON.stringify(generateOpenApi(app as any, hidden));
}

test('the generator would list the switch, and hiding PTXP_ADMIN_PATH removes every operation of it', () => {
  expect(spec([])).toContain('/internal/admin/ptxp/orgs');
  const hidden = spec([PTXP_ADMIN_PATH]);
  expect(hidden).not.toMatch(/ptxp/i);
  expect(hidden).toContain('/internal/admin/other.json');
});

test('server.ts mounts the route at PTXP_ADMIN_PATH and hides it from /openapi.json outside any flag condition', () => {
  const src = readFileSync(join(import.meta.dir, '..', 'server.ts'), 'utf8');
  expect(src).toContain('app.route(PTXP_ADMIN_PATH, ptxpAdminRoute);');
  const start = src.indexOf('const hiddenApiPrefixes = ');
  const body = src.slice(start, src.indexOf('\n];', start));
  expect(body).toMatch(/^\s{2}PTXP_ADMIN_PATH,$/m);
  expect(src.match(/\/internal\/admin\/ptxp/g) ?? []).toEqual([]);
});
