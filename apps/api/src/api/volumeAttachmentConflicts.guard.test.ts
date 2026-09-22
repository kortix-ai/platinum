// A Postgres index name must not be able to reach a response body.
//
// WHAT BROKE. `POST /v1/sandboxes` with `volumes[]` answered
//
//   500 {"error":"duplicate key value violates unique constraint
//        \"volume_attachments_one_live_rw_per_legacy_volume_uq\"","code":"internal"}
//
// whenever it lost the race it is designed to lose: a volume the control plane
// already reads as `available` whose attachment row is still live, the shape an
// abrupt guest death leaves behind. The same hole sat in clone, fork, both
// restore paths and the host command-completion replay. It was fixed once in
// volumes.ts and stayed open in the others, because nothing said the rule
// applied anywhere else.
//
// THE RULE THIS PINS. Classification happens at the INSERT, not only in the
// catch. Every `insert(volumeAttachments)` in these two files converts a
// live-attachment unique violation into the typed conflict before it can
// propagate, so the raw driver text is unreachable from a body no matter what
// any catch above it does — including a catch written next year by someone who
// never read this. The route catches then answer the 409 it always was.
//
// SOURCE-LEVEL ON PURPOSE. A runtime proof would have to drive POST
// /v1/sandboxes, /clone, /fork, both restores and /commands/complete to the
// exact interleaving each race needs, against a stubbed DB deep enough to reach
// the INSERT — six fragile harnesses that would still say nothing about the
// seventh call site somebody adds. The scan below fails on a new unwrapped
// insert, which is the regression that actually happens. The other half — that
// the classifier matches the REAL driver shape and the REAL index names — is
// proved against a real database in volumeAttachmentConflicts.int.test.ts, and
// neither half is worth much alone.

import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  volumeAttachmentConflict,
  volumeAttachmentConflictResponse,
  VOLUME_IN_USE,
  VOLUME_MOUNT_PATH_IN_USE,
} from './volumeAttachmentConflicts';

const read = (f: string) => readFileSync(join(import.meta.dir, f), 'utf8').split('\n');

/** Comment lines are prose about the rule, not call sites subject to it. */
const isComment = (line: string) => /^\s*(\/\/|\*|\/\*)/.test(line);

// The files that admit attachment rows outside volumes.ts. Add a file here when
// it starts inserting volume_attachments — that is the point.
const FILES = ['sandboxes.ts', 'hosts.ts'];

test('every volume_attachments INSERT classifies its own unique violation', () => {
  const unwrapped: string[] = [];
  let inserts = 0;
  for (const file of FILES) {
    const lines = read(file);
    lines.forEach((line, i) => {
      if (isComment(line) || !line.includes('insert(volumeAttachments)')) return;
      inserts++;
      // Opened by a try within a couple of lines above …
      const opened = lines.slice(Math.max(0, i - 3), i).some((l) => l.trim() === 'try {');
      // … and closed by a catch that runs the error through the classifier,
      // before any further insert site.
      const after = lines.slice(i + 1, i + 26);
      const nextInsert = after.findIndex((l) => !isComment(l) && l.includes('insert(volumeAttachments)'));
      const window = nextInsert === -1 ? after : after.slice(0, nextInsert);
      const classified = window.some((l) => l.includes('volumeAttachmentConflictError('));
      if (!opened || !classified) unwrapped.push(`${file}:${i + 1}: ${line.trim().slice(0, 90)}`);
    });
  }
  // A silent zero would make this test pass by finding nothing.
  expect(inserts).toBeGreaterThanOrEqual(6);
  expect(unwrapped).toEqual([]);
});

test('a catch that renders a driver message answers the attachment conflict first', () => {
  // The two fallbacks that put `String(error?.message ?? error)` in a body.
  // Reaching one with an unclassified attachment collision is how the index
  // name used to ship; the mapper has to run before them.
  const unguarded: string[] = [];
  let renderings = 0;
  for (const file of FILES) {
    const lines = read(file);
    lines.forEach((line, i) => {
      if (isComment(line) || !/String\(error\?\.message \?\? error\)/.test(line)) return;
      if (!line.includes('c.json(')) return;
      renderings++;
      const before = lines.slice(Math.max(0, i - 14), i);
      if (!before.some((l) => l.includes('volumeAttachmentConflictResponse('))) {
        unguarded.push(`${file}:${i + 1}: ${line.trim().slice(0, 90)}`);
      }
    });
  }
  expect(renderings).toBeGreaterThanOrEqual(2);
  expect(unguarded).toEqual([]);
});

test('every live-attachment index renders a clean 409, name and SQLSTATE stripped', () => {
  const indexes = [
    ['volume_attachments_one_live_rw_per_legacy_volume_uq', VOLUME_IN_USE],
    ['volume_attachments_one_live_rw_per_volume_uq', VOLUME_IN_USE],
    ['volume_attachments_active_sandbox_mount_uq', VOLUME_MOUNT_PATH_IN_USE],
    ['volume_attachments_active_volume_sandbox_mount_uq', VOLUME_MOUNT_PATH_IN_USE],
  ] as const;
  for (const [name, code] of indexes) {
    const answer = volumeAttachmentConflictResponse({
      code: '23505',
      constraint_name: name,
      message: `duplicate key value violates unique constraint "${name}"`,
    });
    expect(answer, name).not.toBeNull();
    expect(answer!.status).toBe(409);
    expect(answer!.body.code).toBe(code);
    const rendered = JSON.stringify(answer!.body);
    expect(rendered).not.toContain('volume_attachments');
    expect(rendered).not.toContain('duplicate key');
    expect(rendered).not.toContain('23505');
    expect(rendered).not.toContain('unique constraint');
  }
});

test('23505 is not blanket-mapped to 409', () => {
  // The gateway session fence is a write-authority failure, not "this
  // attachment already exists"; it keeps whatever its own call site decided.
  expect(volumeAttachmentConflict({ code: '23505', constraint_name: 'volume_attachments_gateway_session_uq' })).toBeNull();
  // Another table's unique index, an unnamed violation, and a non-unique error.
  expect(volumeAttachmentConflict({ code: '23505', constraint_name: 'sbx_idem_org_actor_key_uniq' })).toBeNull();
  expect(volumeAttachmentConflict({ code: '23505' })).toBeNull();
  expect(volumeAttachmentConflict({ code: '23503', constraint_name: 'volume_attachments_active_sandbox_mount_uq' })).toBeNull();
  expect(volumeAttachmentConflict(new Error('boom'))).toBeNull();
  expect(volumeAttachmentConflict(null)).toBeNull();
});

test('the index names the classifier answers to still exist in the schema', () => {
  // A renamed or dropped index silently turns every one of these collisions
  // back into a 500 with the NEW name in the body. The classifier's table and
  // the schema have to be changed together.
  const schema = readFileSync(join(import.meta.dir, '..', 'db', 'schema.ts'), 'utf8');
  for (const name of [
    'volume_attachments_one_live_rw_per_legacy_volume_uq',
    'volume_attachments_active_sandbox_mount_uq',
    'volume_attachments_active_volume_sandbox_mount_uq',
  ]) {
    expect(schema, name).toContain(name);
  }
});
