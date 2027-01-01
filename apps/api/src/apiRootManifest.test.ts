// GET / on the API host (server.ts): the manifest developers and agents read first when they point anything at
// api.platinum.dev. Until 2026-11-16 it claimed a "14 ms warm-start" that no page publishes and sent `docs` to the
// private GitHub repo (a 404 outside the org). Read from the source: importing server.ts boots the control plane.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = readFileSync(join(import.meta.dir, 'server.ts'), 'utf8');
const root = SRC.slice(SRC.indexOf("app.get('/', (c) => c.json({"), SRC.indexOf('}));', SRC.indexOf("app.get('/', (c) => c.json({")));

describe('API root manifest', () => {
  test('is found', () => {
    expect(root.length).toBeGreaterThan(100);
    expect(root).toContain('sourceVersion: SOURCE_VERSION'); // the deploy gates read this; untouched
  });

  test('docs points at the public documentation', () => {
    expect(root).toMatch(/docs: 'https:\/\/platinum\.dev\/docs',/);
    expect(root).not.toContain('github.com');
  });

  test('the description states no latency figure', () => {
    const [, description] = root.match(/description: '([^']+)'/)!;
    expect(description).toBe('Hardware-isolated sandboxes for AI agents — one microVM per sandbox.');
    expect(description).not.toMatch(/\d+\s*ms/);
  });
});
