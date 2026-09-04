import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { manifestFromWrangler, parseJsonc } from '../src/workers';

// THE MANIFEST WE SEND IS THE ONE CELLD WOULD WRITE. The fixture is a manifest
// celld 0.3.0 itself produced for this wrangler.json on 2026-09-04; the
// generator has to match it field for field, not merely look plausible.
const wrangler = JSON.parse(readFileSync(new URL('./fixtures/wrangler.pi-agent.json', import.meta.url), 'utf8'));
const celld = JSON.parse(readFileSync(new URL('./fixtures/celld-manifest.json', import.meta.url), 'utf8'));

describe('manifestFromWrangler', () => {
  test('matches the manifest celld wrote for the same wrangler.json, field for field', () => {
    const m = manifestFromWrangler(wrangler);
    expect(m.script_name).toBe(celld.script_name);
    expect(m.main_module).toBe(celld.main_module);
    expect(m.do_classes).toEqual(celld.do_classes);
    expect(m.sqlite_classes).toEqual(celld.sqlite_classes);
    expect(m.raw_metadata).toEqual(celld.raw_metadata);
  });
  test('vars become plain_text bindings sorted by name, after the Durable Object bindings', () => {
    const m = manifestFromWrangler({ name: 'w', vars: { Z: '1', A: '2' }, durable_objects: { bindings: [{ name: 'D', class_name: 'C' }] } });
    expect((m.raw_metadata.bindings as any[]).map((b) => b.name)).toEqual(['D', 'A', 'Z']);
  });
  test('a config without a name is refused', () => {
    expect(() => manifestFromWrangler({ name: '' })).toThrow(/name/);
  });
});

describe('parseJsonc', () => {
  test('comments and trailing commas go, strings with // and /* survive', () => {
    const v = parseJsonc('{\n  // a comment\n  "a": "http://x/*not a comment*/", /* block */\n  "b": [1, 2,],\n}\n');
    expect(v).toEqual({ a: 'http://x/*not a comment*/', b: [1, 2] });
  });
});
