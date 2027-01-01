// The docs never name the apps API, also when they are built from the committed spec, which describes it for the SDKs.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadSpec } from '../lib/openapi';

const file = join(import.meta.dirname, '../../api/openapi.codegen.json');
const isApp = (path: string) => /^\/v1\/apps(\/|$)/.test(path);
before(() => { process.env.PT_OPENAPI_SPEC_FILE = file; });
after(() => { delete process.env.PT_OPENAPI_SPEC_FILE; });

test('the public reference leaves the apps out', async () => {
  assert.ok(Object.keys(JSON.parse(readFileSync(file, 'utf8')).paths).some(isApp));
  const shown = Object.keys((await loadSpec()).paths);
  assert.deepEqual(shown.filter(isApp), []);
  assert.ok(shown.includes('/v1/sandboxes/{id}'));
});
