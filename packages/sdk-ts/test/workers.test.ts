import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { manifestFromWrangler, parseJsonc } from '../src/workers';

// THE MANIFEST WE SEND IS THE ONE CELLD WOULD WRITE. Each fixture is a
// manifest celld 0.6.2 itself produced for the matching wrangler config
// (2026-10-19; 0.3.0 wrote the same fields for the pi-agent one); the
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
  test('Durable Objects, a service binding and vars: celld\'s order and shapes exactly', () => {
    const cfg = JSON.parse(readFileSync(new URL('./fixtures/wrangler.services.json', import.meta.url), 'utf8'));
    const want = JSON.parse(readFileSync(new URL('./fixtures/celld-manifest.services.json', import.meta.url), 'utf8'));
    const m = manifestFromWrangler(cfg);
    expect(m.do_classes).toEqual(want.do_classes);
    expect(m.sqlite_classes).toEqual(want.sqlite_classes);
    expect(m.raw_metadata).toEqual(want.raw_metadata);
  });
  test('what only celld can deploy is refused by name, never dropped', () => {
    expect(() => manifestFromWrangler({ name: 'w', kv_namespaces: [{ binding: 'KV', id: 'x' }], queues: {} })).toThrow(/kv_namespaces, queues: only `celld deploy`/);
    expect(() => manifestFromWrangler({ name: 'w', triggers: { crons: ['* * * * *'] } })).toThrow(/triggers/);
    expect(manifestFromWrangler({ name: 'w', kv_namespaces: [] }).script_name).toBe('w');   // an empty list declares nothing
  });
  test('a non-string var is refused, as celld refuses it', () => {
    expect(() => manifestFromWrangler({ name: 'w', vars: { LIMITS: { items: 10 } } })).toThrow(/LIMITS must be a string/);
  });

  test('vars become plain_text bindings sorted by name, after the Durable Object bindings', () => {
    const m = manifestFromWrangler({ name: 'w', vars: { Z: '1', A: '2' }, durable_objects: { bindings: [{ name: 'D', class_name: 'C' }] } });
    expect((m.raw_metadata.bindings as any[]).map((b) => b.name)).toEqual(['D', 'A', 'Z']);
  });
  test('compatibility_flags reach the manifest as celld deploy writes them (js_rpc and friends change run time behavior)', () => {
    const m = manifestFromWrangler({ name: 'w', compatibility_date: '2025-01-01', compatibility_flags: ['js_rpc', 'nodejs_compat'] });
    expect(m.raw_metadata.compatibility_flags).toEqual(['js_rpc', 'nodejs_compat']);
    expect(manifestFromWrangler({ name: 'w' }).raw_metadata.compatibility_flags).toBeUndefined();
    expect(() => manifestFromWrangler({ name: 'w', compatibility_flags: 'js_rpc' as any })).toThrow(/array of strings/);
    expect(() => manifestFromWrangler({ name: 'w', compatibility_flags: [1] as any })).toThrow(/array of strings/);
  });

  test('limits.cpu_ms and limits.subrequests reach the manifest as celld deploy writes them; anything else is refused', () => {
    expect(manifestFromWrangler({ name: 'w', limits: { cpu_ms: 120000 } }).raw_metadata.limits).toEqual({ cpu_ms: 120000 });
    expect(manifestFromWrangler({ name: 'w' }).raw_metadata.limits).toBeUndefined();
    expect(() => manifestFromWrangler({ name: 'w', limits: { cpu_ms: 0 } })).toThrow(/from 1 to 300000/);
    expect(() => manifestFromWrangler({ name: 'w', limits: { cpu_ms: 300001 } })).toThrow(/from 1 to 300000/);
    expect(() => manifestFromWrangler({ name: 'w', limits: { cpu_ms: 1.5 } })).toThrow(/whole number/);
    expect(manifestFromWrangler({ name: 'w', limits: { subrequests: 50 } }).raw_metadata.limits).toEqual({ subrequests: 50 });
    expect(manifestFromWrangler({ name: 'w', limits: { cpu_ms: 100, subrequests: 10_000_000 } }).raw_metadata.limits).toEqual({ cpu_ms: 100, subrequests: 10_000_000 });
    expect(() => manifestFromWrangler({ name: 'w', limits: { subrequests: 0 } })).toThrow(/from 1 to 10000000/);
    expect(() => manifestFromWrangler({ name: 'w', limits: { subrequests: 10_000_001 } })).toThrow(/from 1 to 10000000/);
    expect(() => manifestFromWrangler({ name: 'w', limits: { memory_mb: 128 } as any })).toThrow(/limits.memory_mb. is not supported/);
    expect(() => manifestFromWrangler({ name: 'w', limits: 5 as any })).toThrow(/must be an object/);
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
