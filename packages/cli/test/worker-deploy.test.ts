// `pt worker deploy` derives the manifest from the BUILT config when there is one.
//
// A project built with the Platinum bindings has `.platinum-build/wrangler.json`
// carrying the store Durable Object and the `__PT_SELF` service binding. Reading
// the project's own wrangler.jsonc instead deploys a Worker with no KV, R2 or
// queues — measured on dev 2026-09-05: one plain_text var survived.
import { test, expect } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readWrangler, bundleModule } from '../src/commands/worker';

function project(withBuild: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), 'pt-worker-'));
  writeFileSync(join(dir, 'wrangler.jsonc'), `{ "name": "shop", "main": "src/index.js", /* raw */ "kv_namespaces": [{ "binding": "SESSIONS", "id": "x" }] }`);
  if (withBuild) {
    mkdirSync(join(dir, '.platinum-build', 'lib'), { recursive: true });
    writeFileSync(join(dir, '.platinum-build', 'wrangler.json'), JSON.stringify({
      name: 'shop', main: 'entry.js',
      durable_objects: { bindings: [{ name: '__PT_STORE', class_name: 'PlatinumStore' }] },
      services: [{ binding: '__PT_SELF', service: 'shop' }],
      vars: { __PLATINUM_BINDINGS: '{"kv":[{"binding":"SESSIONS","namespace":"x"}]}' },
    }));
    writeFileSync(join(dir, '.platinum-build', 'entry.js'), 'export default { fetch() { return new Response("ok") } }\n');
  }
  return dir;
}

test('a built project deploys from .platinum-build/wrangler.json — the store and the service binding are there', () => {
  const r = readWrangler(project(true));
  expect(r.built).toBe(true);
  expect(r.dir.endsWith('.platinum-build')).toBe(true);
  expect(r.config.durable_objects.bindings[0].name).toBe('__PT_STORE');
  expect(r.config.services[0]).toEqual({ binding: '__PT_SELF', service: 'shop' });
  expect(r.config.main).toBe('entry.js');
});

test('a project without a build deploys from its own wrangler.jsonc, comments and all', () => {
  const r = readWrangler(project(false));
  expect(r.built).toBe(false);
  expect(r.config.name).toBe('shop');
  expect(r.config.kv_namespaces[0].binding).toBe('SESSIONS');
});

test('a module that is already one file is uploaded as it is; entry.js is bundled into index.js next to it', async () => {
  expect(await bundleModule('/some/dist/index.js')).toBe('/some/dist/index.js');
  const dir = project(true);
  const out = await bundleModule(join(dir, '.platinum-build', 'entry.js'));
  expect(out).toBe(join(dir, '.platinum-build', 'index.js'));
  expect(require('node:fs').readFileSync(out, 'utf8')).toContain('new Response("ok")');
});
