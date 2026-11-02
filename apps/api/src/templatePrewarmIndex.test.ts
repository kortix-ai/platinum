import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// The prewarm pass's `hot` set probes sandboxes by (template_id, created_at) for
// every ready template. Without an index leading on both, each probe reads every
// sandbox ever spawned from the template off the heap (prod 2026-10-28: >25 s,
// the pass cancelled at the statement timeout every cycle). The behavioural
// suites (templatePrewarm*.int.test.ts) cannot see a plan, so pin the pairing.

const read = (rel: string) => readFileSync(join(import.meta.dir, rel), 'utf8');

test('the hot-template probe filters on the columns sandboxes_template_created_idx leads with', () => {
  const src = read('templatePrewarm.ts');
  const hot = src.slice(src.indexOf('hot AS MATERIALIZED'), src.indexOf('copiedHereRecently(sql`t`)'));
  expect(hot).toMatch(/WHERE s\.template_id = t\.id\s+AND s\.created_at > NOW\(\) - /);
});

test('the index is built concurrently, after dropping an invalid copy', () => {
  const m = read('../migrations/2026-10-28-sandboxes-template-created-index.sql');
  expect(m).toContain("to_regclass('sandboxes_template_created_idx')");
  expect(m).toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_template_created_idx\n    ON sandboxes (template_id, created_at DESC);');
});
