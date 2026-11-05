// The edge reads the database with a role granted only the columns below
// (SELECT on those sandboxes columns and token_revocations.token). A query that
// reads more, such as to_jsonb(row) or SELECT *, would also read env_vars and
// fail under that role, so it is refused here first.

import { test, expect } from 'bun:test';

const SANDBOX_COLUMNS = new Set([
  'id', 'internal_ip', 'exposed_ports', 'org_id', 'deleted_at', 'state', 'metadata', 'host_id', 'auto_resume',
]);

const src = await Bun.file(new URL('./server.ts', import.meta.url)).text();
const queries = [...src.matchAll(/DB`([\s\S]*?)`/g)].map((m) => m[1].replace(/\s+/g, ' ').trim());

test('the edge never reads a whole row', () => {
  expect(queries.length).toBeGreaterThan(0);
  for (const q of queries) {
    expect(q).not.toMatch(/to_jsonb\s*\(|row_to_json\s*\(|SELECT\s+\*|\.\*/i);
  }
});

test('every sandboxes query names only the granted columns', () => {
  const onSandboxes = queries.filter((q) => /\bFROM\s+sandboxes\b/i.test(q));
  expect(onSandboxes.length).toBeGreaterThan(0);
  for (const q of onSandboxes) {
    const list = /^SELECT\s+([\s\S]+?)\s+FROM\s+sandboxes\b/i.exec(q)?.[1] ?? '';
    const cols = list.split(',').map((c) => c.trim());
    expect(cols.length).toBeGreaterThan(0);
    for (const c of cols) expect(SANDBOX_COLUMNS.has(c)).toBe(true);
    // WHERE/ORDER may only touch granted columns too.
    const rest = q.slice(q.search(/\bFROM\s+sandboxes\b/i));
    expect(rest).not.toMatch(/env_vars|archive_s3|backup_s3|snap_refs|secrets_/);
  }
});

test('the only other table is token_revocations, token column only', () => {
  for (const q of queries.filter((q) => !/\bFROM\s+sandboxes\b/i.test(q))) {
    expect(q).toMatch(/^SELECT token FROM token_revocations$/);
  }
});
