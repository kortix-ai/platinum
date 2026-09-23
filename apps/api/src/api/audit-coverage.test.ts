// Every mutating route must audit itself — enforced structurally.
//
// auditSafetyNet catches a handler that forgets, but only as a generic
// `unaudited_mutation` row: no action name, no resource id, no metadata. That
// is a tombstone, not an audit trail. Prod, 7 days to 2026-07-29:
//
//     /v1/templates/from-build/presign  POST   242
//     /v1/templates/from-build          POST   230
//     /v1/templates/from-spec           POST     8
//     /v1/templates/from-patch          POST     7
//     /v1/templates/tpl_…               DELETE  12
//
// 499 of ~700 unaudited mutations were templates.ts, which had twelve mutating
// routes and zero audit() calls. Every template build, patch and delete in
// production was recorded as "something mutated here" — you could not answer
// who deleted a template, or which org built what, from the audit log.
//
// So the net worked exactly as designed and nobody noticed for months, because
// nothing FAILS when a route skips auditing. This test is that failure. It
// parses the route files and asserts each mutating handler contains an audit
// call, so a new endpoint cannot repeat it.
//
// Pure source analysis — no DB, no server, runs in CI on every push.

import { test, expect } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const DIR = import.meta.dir;

/** Handlers that deliberately do not audit, each with the reason it is exempt.
 *  Adding a line here is a decision someone has to write down — which is the
 *  point. Keyed `file:method:path`. */
const EXEMPT: Record<string, string> = {
  // ── The host↔control-plane machine channel. Authenticated by host key, not by
  // a user, and called continuously: a heartbeat every 5s per host, a command
  // poll in a tight loop. One audit row each would be millions of rows a day and
  // would bury every human action in the log. These are covered by host_events.
  'hosts.ts:POST:/register': 'machine channel — host key, not a user actor',
  'hosts.ts:POST:/:id/heartbeat': 'machine channel — every 5s per host',
  'hosts.ts:POST:/:id/state': 'machine channel — host self-report',
  'hosts.ts:POST:/:id/commands/poll': 'machine channel — tight poll loop',
  'hosts.ts:POST:/:id/commands/ack': 'machine channel — per command',
  'hosts.ts:POST:/:id/evictable-stop-snaps': 'machine channel — a read-only query (which stopped sandboxes may drop their local memory image); POST only so the host reuses its JSON client',
  'hosts.ts:POST:/:id/commands/complete': 'machine channel — per command',
  'hosts.ts:POST:/:id/build-logs': 'machine channel — build log streaming',
  'hosts.ts:POST:/:id/vsock-cert': 'machine channel — per-VM cert issue',
  'hosts.ts:POST:/:id/sandboxes/:sbxId/snap-refs': 'machine channel — snapshot bookkeeping',
  'hosts.ts:POST:/:id/sandboxes/:sbxId/no-stop-snapshot': 'machine channel — the host reporting that a teardown produced no snapshot; annotates error_message only, never state',
  'hosts.ts:POST:/:id/sandboxes/:sbxId/prefault-ram-discarded': 'machine channel — the host reporting that a stop degraded to disk-only and discarded guest RAM; records a host_event only, never state or columns',
  'hosts.ts:POST:/:id/sandboxes/:sbxId/replica-arrived': 'machine channel — replication callback',
  // Attachment lifecycle and quota mutation protocol for the root-only
  // Shared Volume write gateway. These are host-key-authenticated data-plane
  // calls, not user actions. Per-operation identity and outcome are retained in
  // shared_volume_rw_attachments / shared_volume_mutation_reservations, while
  // aggregate outcomes are exported as gateway metrics. Emitting a human audit
  // row per file or multipart part would drown the audit log just like command
  // polling and direct file I/O.
  'hosts.ts:POST:/:id/shared-volume-rw/open': 'machine data plane — durable attachment row and gateway metrics',
  'hosts.ts:POST:/:id/shared-volume-rw/activate': 'machine data plane — durable attachment row and gateway metrics',
  'hosts.ts:POST:/:id/shared-volume-rw/reserve': 'machine data plane — durable reservation row and gateway metrics',
  'hosts.ts:POST:/:id/shared-volume-rw/commit': 'machine data plane — durable reservation row and gateway metrics',
  'hosts.ts:POST:/:id/shared-volume-rw/abort': 'machine data plane — durable reservation row and gateway metrics',
  'hosts.ts:POST:/:id/shared-volume-rw/recover': 'machine data plane — read-only recovery of durable reservation rows',
  'hosts.ts:POST:/:id/shared-volume-rw/close': 'machine data plane — durable attachment row and gateway metrics',
  'cacheNodes.ts:POST:/:id/heartbeat': 'machine channel — every 5s per cache node; state and counters are retained on cache_nodes',
  // Enrollment install-progress breadcrumbs, ticked once per stage as the
  // box's oneshot works through the install (inventory -> disk prep -> TLS ->
  // register) — a machine channel bearing the one-time ctok, not a user
  // actor. One audit row per tick would bury the log for a stage list that's
  // already fully retained on cache_node_bootstrap_tokens.install_stage.
  'cacheNodes.ts:POST:/enrollment/stage': 'machine channel — install-progress ticks; retained on cache_node_bootstrap_tokens.install_stage',
  // The storage fleet's two machine channels, exempt on exactly the reasoning
  // the cache fleet's are. The heartbeat is the control channel — every node
  // beats continuously and the full state, counters and depool decision are
  // retained on storage_nodes, so a row per beat would bury every human action
  // in the log while adding nothing the row does not already hold.
  'storageNodes.ts:POST:/:id/heartbeat': 'machine channel — continuous per storage node; state and counters are retained on storage_nodes',
  // Install-progress breadcrumbs, ticked once per stage as the box's oneshot
  // works through the install (inventory -> disk prep -> register). A machine
  // channel bearing the one-time stok, not a user actor, and the whole stage
  // list is already retained on storage_node_bootstrap_tokens.install_stage.
  // Every OTHER mutating route in that file audits, enrollment/inventory and
  // plan approval included — those are the ones an operator has to be able to
  // answer for.
  'storageNodes.ts:POST:/enrollment/stage': 'machine channel — install-progress ticks; retained on storage_node_bootstrap_tokens.install_stage',
  // POST only because it carries a batch of ids in the body. It reads the
  // canonical egress policy for sandboxes the calling host already runs and
  // mutates nothing; a row per recovery batch would bury the log for a
  // credentialless read the host could equally have made 256 times as a GET.
  'hosts.ts:POST:/:id/egress-policies': 'machine channel — read-only batch fetch, mutates nothing',

  // ── Per-operation data-plane I/O inside a sandbox. A busy box does thousands
  // of file ops; auditing each would bury the control-plane events. This is the
  // same boundary NET_SKIP draws in audit.ts — keep the two in agreement.
  'sandboxes.ts:PUT:/:id/files': 'data-plane file I/O — see NET_SKIP',
  // Same handler and the same boundary as the write above — it differs only in
  // which verb the guest is asked for (replace_file rather than write_file),
  // and NET_SKIP's /files\b already covers the path.
  'sandboxes.ts:PUT:/:id/files/atomic': 'data-plane file I/O — see NET_SKIP',
  'sandboxes.ts:DELETE:/:id/files': 'data-plane file I/O — see NET_SKIP',
  'sandboxes.ts:POST:/:id/files/mkdir': 'data-plane file I/O — see NET_SKIP',
  'sandboxes.ts:POST:/:id/files/replace': 'data-plane file I/O — see NET_SKIP',
  'sandboxes.ts:POST:/:id/share/mkdir': 'data-plane share I/O — see NET_SKIP',
  'sandboxes.ts:POST:/:id/share/put': 'data-plane share I/O — see NET_SKIP',
  'sandboxes.ts:DELETE:/:id/share/delete': 'data-plane share I/O — see NET_SKIP',
  
  // ── Unauthenticated public form: no AuthCtx to attribute, and org_id-NULL
  // rows from anonymous spam are worse than no rows (audit.ts agrees).
  'contact.ts:POST:/': 'unauthenticated public form — nothing to attribute',
  'cluster.ts:POST:/hosts/providers/scaleway/provision': 'design-stage stub — returns 501/planned-shape, mutates nothing',
};

/** apps.ts start/stop/restart are ONE-LINE DELEGATING handlers:
 *
 *      .post('/:id/stop', (c) => appSbxOp(c, 'stop'))
 *
 *  and appSbxOp audits `app.${op}` for all three. The scan reads a handler's own
 *  body, so it cannot see through the delegation and reported them as gaps. They
 *  are audited — listing them here records WHERE, so the next reader does not
 *  re-investigate and does not "fix" them by adding a second audit call. */
const AUDITED_VIA_HELPER: Record<string, string> = {
  'apps.ts:POST:/:id/start': 'appSbxOp → audit(app.start)',
  'apps.ts:POST:/:id/stop': 'appSbxOp → audit(app.stop)',
  'apps.ts:POST:/:id/restart': 'appSbxOp → audit(app.restart)',
};

/** The remaining gap. EMPTY as of 2026-07-30 — every mutating route in this
 *  directory now audits, or is listed above with the reason it does not need to.
 *
 *  It stays here on purpose. The ratchet reads "nothing may join this list",
 *  which is a stronger and clearer statement than deleting the mechanism, and a
 *  future route that cannot audit yet has an obvious place to be recorded
 *  rather than quietly skipped. */
const BASELINE = new Set<string>([]);

/** Split a route file into (method, path, body) per mutating handler.
 *  Paren-matched from the route call itself, so it handles BOTH a block body
 *  (`async (c) => { … }`) and an expression body (`(c) => shareDispatch(c, …)`)
 *  — the share routes use the latter, and brace-matching alone walked past the
 *  end of the call into the next handler. String- and comment-aware, so a
 *  bracket inside a message or a regex literal cannot end a handler early. */
function handlers(src: string): Array<{ method: string; path: string; body: string }> {
  const out: Array<{ method: string; path: string; body: string }> = [];
  const re = /\.(post|put|patch|delete)\(\s*(['"`])([^'"`]*)\2\s*,/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const open = src.indexOf('(', m.index);
    let depth = 0, i = open, str: string | null = null, esc = false;
    for (; i < src.length; i++) {
      const ch = src[i];
      if (str) {
        if (esc) { esc = false; continue; }
        if (ch === '\\') { esc = true; continue; }
        if (ch === str) str = null;
        continue;
      }
      if (ch === '/' && src[i + 1] === '/') { i = src.indexOf('\n', i); if (i < 0) break; continue; }
      if (ch === '/' && src[i + 1] === '*') { i = src.indexOf('*/', i) + 1; if (i < 1) break; continue; }
      if (ch === '"' || ch === "'" || ch === '`') { str = ch; continue; }
      if (ch === '(') depth++;
      else if (ch === ')' && --depth === 0) break;
    }
    out.push({ method: m[1].toUpperCase(), path: m[3], body: src.slice(open, i + 1) });
  }
  return out;
}

const FILES = readdirSync(DIR)
  .filter((f) => f.endsWith('.ts') && !f.includes('.test.') && !f.startsWith('_'))
  .sort();

test('the scan actually finds routes (guard against a parser that matches nothing)', () => {
  const total = FILES.reduce((n, f) => n + handlers(readFileSync(join(DIR, f), 'utf8')).length, 0);
  // A regex that silently stops matching would make every assertion below pass
  // vacuously — which is precisely how this gap survived in the first place.
  expect(total).toBeGreaterThan(40);
});

test('every mutating route audits itself', () => {
  const missing: string[] = [];
  for (const f of FILES) {
    for (const h of handlers(readFileSync(join(DIR, f), 'utf8'))) {
      const key = `${f}:${h.method}:${h.path}`;
      if (EXEMPT[key]) continue;
      if (/\b(audit|auditRaw|writeAudit)\s*\(/.test(h.body)) continue;
      if (AUDITED_VIA_HELPER[key]) continue;   // audited by a shared helper
      if (BASELINE.has(key)) continue;         // known gap, tracked above
      missing.push(key);
    }
  }
  expect(missing).toEqual([]);
});

test('templates.ts specifically — the file that was 93% of the gap', () => {
  const hs = handlers(readFileSync(join(DIR, 'templates.ts'), 'utf8'));
  expect(hs.length).toBeGreaterThanOrEqual(12);
  for (const h of hs) {
    expect(/\baudit\s*\(c,\s*'template\./.test(h.body),
      `${h.method} ${h.path} must audit a template.* action`).toBe(true);
  }
});

test('the baseline only shrinks — a fixed route must be removed from it', () => {
  const stillMissing = new Set<string>();
  for (const f of FILES) {
    for (const h of handlers(readFileSync(join(DIR, f), 'utf8'))) {
      if (!/\b(audit|auditRaw|writeAudit)\s*\(/.test(h.body)) stillMissing.add(`${f}:${h.method}:${h.path}`);
    }
  }
  // Left in the baseline after it started auditing: delete the line, so the
  // list keeps measuring the real remaining gap instead of drifting into
  // decoration.
  expect([...BASELINE].filter((k) => !stillMissing.has(k))).toEqual([]);
  // And the helper list must stay honest the other way: if one of those
  // handlers stops delegating, it is a real gap again.
  for (const k of Object.keys(AUDITED_VIA_HELPER)) {
    expect(stillMissing.has(k), `${k} no longer delegates — it must audit inline now`).toBe(true);
  }
});

test('no exemption is stale — every key still names a real route', () => {
  const live = new Set<string>();
  for (const f of FILES) {
    for (const h of handlers(readFileSync(join(DIR, f), 'utf8'))) live.add(`${f}:${h.method}:${h.path}`);
  }
  // An exemption that no longer matches anything is a silent hole waiting for a
  // route to be added back under the same path.
  expect(Object.keys(EXEMPT).filter((k) => !live.has(k))).toEqual([]);
  expect([...BASELINE].filter((k) => !live.has(k))).toEqual([]);
  expect(Object.keys(AUDITED_VIA_HELPER).filter((k) => !live.has(k))).toEqual([]);
});

test('the private-repo token never reaches the audit log', () => {
  // from-git accepts `token` for private clones. It is not persisted on the
  // template row and is redacted from build logs on the host; the audit
  // metadata must not reintroduce it.
  const src = readFileSync(join(DIR, 'templates.ts'), 'utf8');
  for (const h of handlers(src)) {
    const call = h.body.match(/await audit\(c,[\s\S]*?\}\);/g) ?? [];
    for (const c of call) expect(c).not.toContain('body.token');
  }
});
