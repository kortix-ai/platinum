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
  // ── Managed PI's worker channel (/agent-worker/v1): a session's own worker,
  // authenticated by that session's worker token, not by a user. The journal
  // posts after every burst of events and the heartbeat every minute of a run:
  // the user actions they carry are audited where the user sent them.
  'agents.ts:POST:/journal': 'machine channel — the session worker copies its event log (worker token)',
  'agents.ts:PUT:/blobs/:blob': 'machine channel — the session worker copies a blob its events name (worker token)',
  'agents.ts:POST:/heartbeat': 'machine channel — every minute of a run (worker token)',
  // ── The host↔control-plane machine channel. Authenticated by host key, not by
  // a user, and called continuously: a heartbeat every 5s per host, a command
  // poll in a tight loop. One audit row each would be millions of rows a day and
  // would bury every human action in the log. These are covered by host_events.
  'hosts.ts:POST:/register': 'machine channel — host key, not a user actor',
  'hosts.ts:POST:/:id/heartbeat': 'machine channel — every 5s per host',
  'hosts.ts:POST:/:id/state': 'machine channel — host self-report',
  'hosts.ts:POST:/:id/commands/poll': 'machine channel — tight poll loop',
  'hosts.ts:POST:/:id/commands/ack': 'machine channel — per command',
  'hosts.ts:POST:/:id/commands/release-claims': 'machine channel — once per agent start; the CP logs what it released',
  'hosts.ts:POST:/:id/evictable-scratch': 'machine channel — a read-only query (which stopped sandboxes\' scratch disks the host may delete under disk pressure); POST only so the host reuses its JSON client',
  'hosts.ts:POST:/:id/scratch/evicted': 'machine channel — the host reports scratch files it deleted under disk pressure; recorded as sandbox_scratch_disks.state',
  'hosts.ts:POST:/:id/evictable-stop-snaps': 'machine channel — a read-only query (which stopped sandboxes may drop their local memory image); POST only so the host reuses its JSON client',
  'hosts.ts:POST:/:id/claimed-ips': 'machine channel — a read-only query (the guest IPs claimed on this host by resumable rows, including archived ones the host cannot see); POST only so the agent can send the hash it holds for diffing (claimedGuestIps.ts). Added with #1533 without its exemption, which failed this test and blocked deploys.',
  'hosts.ts:POST:/:id/commands/complete': 'machine channel — per command',
  'hosts.ts:POST:/:id/runner-cache/binding': 'machine channel — a read-only query (which org, repository and job a runner VM at this guest address serves, for the host\'s cache); POST only so the host reuses its JSON client',
  'hosts.ts:POST:/:id/runner-cache/git-source': 'machine channel — a read-only query (a repository\'s name and a short-lived contents:read token for the host\'s git warm cache); POST only so the host reuses its JSON client',
  'hosts.ts:POST:/:id/build-logs': 'machine channel — build log streaming',
  'hosts.ts:POST:/:id/build-login': 'machine channel — the host asks for the login of the image it is pulling, once per run of the build; recorded on the command, and the release that asked for the build is audited',
  'hosts.ts:POST:/:id/cell-state': 'machine channel: every running cell\'s celld /state summary every 30 s, replacing the host\'s previous report (cellStates.ts)',
  'hosts.ts:POST:/:id/net-usage': 'machine channel: per-sandbox egress counters every report cycle; recorded in sandbox_egress_hourly and billed as billing_events',
  'hosts.ts:POST:/:id/egress-flows': 'machine channel: which of the host\'s sandboxes are runner VMs, and their new internet destinations every 30 s; a mining-pool hit is recorded as runner_abuse_flags and audited by the abuse response (runners/egressFlows.ts)',
  'hosts.ts:POST:/:id/vsock-cert':'machine channel — per-VM cert issue',
  'hosts.ts:POST:/:id/sandboxes/:sbxId/snap-refs': 'machine channel — snapshot bookkeeping',
  'hosts.ts:POST:/:id/sandboxes/:sbxId/guest-caps': 'machine channel — a create\'s guest caps, template evidence',
  'hosts.ts:POST:/:id/sandboxes/:sbxId/no-stop-snapshot': 'machine channel — the host reporting that a teardown produced no snapshot; annotates error_message only, never state',
  'hosts.ts:POST:/:id/sandboxes/:sbxId/prefault-ram-discarded': 'machine channel — the host reporting that a stop degraded to disk-only and discarded guest RAM; records a host_event only, never state or columns',
  'hosts.ts:POST:/:id/sandboxes/:sbxId/hot-pause-ended': 'machine channel — the host reporting that a hot pause ended with its own stop (hotPause.ts); clears hot_paused_until, records that stop\'s memory_saved and gives back the host capacity the pause kept booked, never state',
  'hosts.ts:POST:/:id/sandboxes/:sbxId/replica-arrived': 'machine channel — replication callback',
  // Volumes v1 host channel: vold and the gateway, per commit / per report.
  // The commits they create are rows in volume_commits, author and all.
  'hosts.ts:POST:/:id/vol/intents': 'machine channel — per commit, before its blocks upload',
  'hosts.ts:POST:/:id/vol/intents/:intentId/release': 'machine channel — per abandoned commit',
  'hosts.ts:POST:/:id/vol/commits': 'machine channel — every volume commit, up to every few seconds per mount; recorded in volume_commits',
  'hosts.ts:POST:/:id/vol/mounts/:mountId/head': 'machine channel — a read-only long-poll; POST only for helpers that only post',
  'hosts.ts:POST:/:id/vol/mounts/:mountId/report': 'machine channel — mount state reports',
  'hosts.ts:POST:/:id/vol/mounts/:mountId/ext4-features': 'machine channel — a writer reporting ext4 features its image carries that the host does not read; recorded as a host_event when the set changes',
  'hosts.ts:POST:/:id/vol/mounts/:mountId/log': 'machine channel: drive change log appends',
  'hosts.ts:POST:/:id/vol/merges/complete': 'machine channel — merge hand-off; recorded as a merge commit in volume_commits',
  'hosts.ts:POST:/:id/vol/merges/:commandId/extend': 'machine channel — a running merge renewing its deadline every few minutes; recorded as host_commands.visibility_timeout_s',
  'hosts.ts:POST:/:id/vol/commits/:commitId/index': 'machine channel — a host reports the late file index of a commit accepted without one (ptxp-v2 P1); recorded as volume_commits.index_sha',
  'hosts.ts:POST:/:id/vol/commits/:commitId/lookup': 'machine channel — a read: what was recorded for a commit id, asked before a retry writes the commit\'s files',
  'hosts.ts:POST:/:id/vol/commits/:commitId/meta-flushed': 'machine channel — a commit\'s inline metadata reached S3; recorded as volume_commits.meta_flushed',
  'hosts.ts:POST:/:id/vol/blocks/flushed': 'machine channel — fast-acked blocks reached S3; recorded by clearing their pending-block records',
  'hosts.ts:POST:/:id/vol/reports': 'machine channel — a host\'s queued flushed, meta-flushed and stored reports in one request; recorded as each of those routes records them',
  'hosts.ts:POST:/:id/vol/chunks/claim': 'machine channel — a format 2 commit asking the chunk catalog which of its chunks the org stores, per batch of chunks; recorded in volume_chunk_refs',
  'hosts.ts:POST:/:id/vol/chunks/stored': 'machine channel — where a format 2 commit stored a pack of chunks; recorded in volume_chunk_refs',
  'hosts.ts:POST:/:id/vol/sharedfs/credentials': 'machine channel — mints short-lived shared volume credentials for the attachments the host serves, on every refresh; writes nothing',
  // Volume data-plane traffic from a user credential.
  'volumes.ts:POST:/:v/heartbeat': 'a temporary volume\'s keep-alive every 30 s; one row each would bury the log',
  'volumes.ts:PUT:/:v/files/upload/:uploadId/blocks/:sha': 'one request per MiB of an upload; the plan and the commit are audited',
  'cacheNodes.ts:POST:/:id/heartbeat': 'machine channel — every 5s per cache node; state and counters are retained on cache_nodes',
  // Enrollment install-progress breadcrumbs, ticked once per stage as the
  // box's oneshot works through the install (inventory -> disk prep -> TLS ->
  // register) — a machine channel bearing the one-time ctok, not a user
  // actor. One audit row per tick would bury the log for a stage list that's
  // already fully retained on cache_node_bootstrap_tokens.install_stage.
  'cacheNodes.ts:POST:/enrollment/stage': 'machine channel — install-progress ticks; retained on cache_node_bootstrap_tokens.install_stage',
  // POST only because it carries a batch of ids in the body. It reads the
  // canonical egress policy for sandboxes the calling host already runs and
  // mutates nothing; a row per recovery batch would bury the log for a
  // credentialless read the host could equally have made 256 times as a GET.
  'hosts.ts:POST:/:id/egress-policies': 'machine channel — read-only batch fetch, mutates nothing',
  // The residential proxy URL for sandboxes the calling host runs, fetched on
  // first use and every 5 minutes after (residentialGrants.ts). Reads only.
  'hosts.ts:POST:/:id/residential-proxy': 'machine channel — read-only grant fetch, mutates nothing',
  // The host edge's direct-tcp poll, every few seconds per host (directTcp.ts).
  // It reads the host's own bindings and records only what the CP ingress records
  // per connection (activity, one metered request per opened connection), neither
  // of which the CP path audits either.
  'hosts.ts:POST:/:id/tcp-bindings': 'machine channel — the edge polls its direct tcp bindings; records activity + request counts only',
  'hosts.ts:POST:/:id/direct-admit': 'machine channel — the host edge asks whether one direct request is admitted (directRouting.ts); a read, plus the host mark a handoff\'s close reads',
  'hosts.ts:POST:/:id/direct-cert': 'machine channel — the host edge sends a CSR for its own wildcard; the CP orders it (one region_state row per host) and answers the certificate',
  'hosts.ts:POST:/:id/direct-sync': 'machine channel — the host edge reports its open direct sockets and what it served; records activity + request counts only, answers which sockets to close',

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
  // Retired: answers 410 gone and changes nothing.
  'sandboxes.ts:POST:/:id/move': 'retired route — always 410 gone, mutates nothing',
  
  // ── Unauthenticated public form: no AuthCtx to attribute, and org_id-NULL
  // rows from anonymous spam are worse than no rows (audit.ts agrees).
  'contact.ts:POST:/': 'unauthenticated public form — nothing to attribute',
  // A card link's scan record (platinum.dev/cm/<id>): anonymous, one per page
  // open or choice. The record IS its card_link_scans row, capped per card per
  // minute; an audit row each would duplicate it with no actor to name.
  'cardLinksAdmin.ts:POST:/:id/scan': 'unauthenticated scan record — the card_link_scans row is the record',
  // A landing on a referral link (platinum.dev/?r=<code>): anonymous, one per
  // visit. The record IS a count in referral_hits; it stores nothing about the
  // visitor, so there is no actor to attribute.
  'referrals.ts:POST:/hit': 'unauthenticated landing count — the referral_hits counter is the record',
  'cluster.ts:POST:/hosts/providers/scaleway/provision': 'design-stage stub — returns 501/planned-shape, mutates nothing',
  // Audio inference, like chat completions on the same router (whose catch-all
  // the scan does not see): one request per spoken sentence or heard turn,
  // each metered as a billing_events row with its org, user and model. An audit
  // row each would bury every human action in the log.
  'inference.ts:POST:/audio/transcriptions': 'inference traffic — one per heard turn, metered in billing_events; changes no state',
  'inference.ts:POST:/audio/speech': 'inference traffic — one per spoken sentence, metered in billing_events; changes no state',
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
  'admin.ts:POST:/archive-tarballs/reap': 'reapRoute() audits admin.archive_tarballs_reaped (sync) for dry and live runs',
  'admin.ts:POST:/archived-backups/reap': 'reapRoute() audits admin.archived_backups_reaped (sync) for dry and live runs',
  'sandboxes.ts:POST:/:id/runner/finish': 'runnerFinish (runners/apiRunner.ts) → audit(sandbox.runner.finish) on every finish that reaches the VM; its delete audits sandbox.delete',
  'apps.ts:POST:/:id/start': 'appSbxOp → audit(app.start)',
  'apps.ts:POST:/:id/stop': 'appSbxOp → audit(app.stop)',
  'apps.ts:POST:/:id/restart': 'appSbxOp → audit(app.restart)',
  'apps.ts:POST:/:id/exec': 'appExec() → audit(app.exec), before the command is sent',
  'apps.ts:POST:/:id/vms/:vm/exec': 'appExec() → audit(app.exec), before the command is sent',
  'apps.ts:POST:/:id/previews/:number/deploy': 'deployPreview() audits app.preview_deploy (sync), naming the pull request',
  'apps.ts:POST:/:id/deploy-hook': 'makeHook() (appDeployHook.ts) audits app.deploy_hook.create (sync)',
  'apps.ts:DELETE:/:id/deploy-hook': 'removeHook() (appDeployHook.ts) audits app.deploy_hook.delete (sync), when there was one',
  'apps.ts:POST:/:id/crons': 'makeCron() audits app.cron.create (sync), naming the job',
  'apps.ts:PATCH:/:id/crons/:cron': 'editCron() audits app.cron.update (sync), naming the job and the fields',
  'apps.ts:DELETE:/:id/crons/:cron': 'deleteCron() audits app.cron.delete (sync), naming the job',
  'apps.ts:POST:/:id/crons/:cron/run': 'runCron() audits app.cron.run (sync), naming the job and the run',
  'apps.ts:PUT:/:id/deployments/:d/crons': 'bringCrons() audits app.cron.bring (sync), naming the release and the jobs',
  'apps.ts:POST:/:id/domains': 'domainAudit() audits app.domain.create (sync), naming the domain',
  'apps.ts:POST:/:id/domains/:did/verify': 'domainAudit() audits app.domain.verify (sync), once the domain is verified',
  'apps.ts:PATCH:/:id/domains/:did': 'domainAudit() audits app.domain.update (sync), naming the domain and where it redirects to',
  'apps.ts:DELETE:/:id/domains/:did': 'domainAudit() audits app.domain.delete (sync), naming the domain',
  'appLogTargets.ts:POST:/': 'note() audits app.log_target.create (sync), naming the host logs go to',
  'appLogTargets.ts:PATCH:/:id': 'note() audits app.log_target.update (sync), naming the fields',
  'appLogTargets.ts:DELETE:/:id': 'note() audits app.log_target.delete (sync), naming the host',
  'appLogTargets.ts:POST:/:id/test': 'note() audits app.log_target.test (sync) with what the service answered',
  'sandboxes.ts:POST:/:id/exec': 'runExecUnderBudget → audit(sandbox.exec) on the direct and the queued path, as the handler did before; a streamed run writes its own row',
  'sandboxes.ts:POST:/:id/clone': 'restoreSnapshotAsNewSandbox → audit(sandbox.clone)',
  'sandboxes.ts:DELETE:/:id/snapshots/:snapId': 'deleteSnapshotRow → audit(snapshot.delete)',
  'sandboxes.ts:DELETE:/snapshots/:snapId': 'deleteSnapshotRow → audit(snapshot.delete)',
  'sandboxes.ts:POST:/:id/processes/:handle/stdin': 'auditProcIo → audit(sandbox.proc_stdin), one row per process per 60 s with calls_since_last_row (procIoAuditFold.ts)',
  'sandboxes.ts:POST:/:id/processes/:handle/resize': 'auditProcIo → audit(sandbox.proc_resize), one row per process per 60 s with calls_since_last_row (procIoAuditFold.ts)',
  'ptxpAdmin.ts:PUT:/orgs/:ref': 'setPtxp() audits ptxp.org_enabled (sync) for every change; a no-op writes nothing and audits nothing',
  'ptxpAdmin.ts:DELETE:/orgs/:ref': 'setPtxp() audits ptxp.org_disabled (sync) for every change; a no-op writes nothing and audits nothing',
  'volumes.ts:PUT:/:v': 'openVolume() audits volume.open or volume.create (shared with POST /v1/volumes if_exists "open")',
  'volumes.ts:PATCH:/:v/s3-config': 'patchS3Config() audits volume.s3_config (shared with PATCH /v1/volumes/{v} s3_config)',
  'volumes.ts:POST:/:v/source/test': 'testConnectedSource() audits volume.source.test (shared with POST /source dry_run)',
};

/** Reads that must stay reads: GET routes whose answer is a diagnosis, kept
 *  free of audit rows (one per poll would bury the log, like the heartbeats
 *  above) and of writes. Each names the modules that build its answer; the
 *  test below fails if the handler starts auditing or any of them starts
 *  writing (a drizzle insert/update/delete, or INSERT/UPDATE/DELETE SQL).
 *  Keyed `file:GET:path`, like EXEMPT. */
const READ_ONLY: Record<string, { reason: string; modules: string[] }> = {
  'volumes.ts:GET:/:v/health': {
    reason: 'why a volume is stuck (vol/health.ts): polled by clients that watch a volume; a diagnosis must not move what it diagnoses (no gateway reassignment, no intent or mount writes)',
    modules: ['../vol/health.ts'],
  },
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
 *  (`async (c) => { … }`) and an expression body (`(c) => putSandboxFile(c, …)`)
 *  — the file upload routes use the latter, and brace-matching alone walked
 *  past the end of the call into the next handler. String- and comment-aware, so a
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

/** One GET handler's call, paren-matched like handlers() above. */
function getHandler(src: string, path: string): string | null {
  const at = src.indexOf(`.get('${path}',`);
  if (at < 0) return null;
  const open = src.indexOf('(', at);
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
    if (ch === '"' || ch === "'" || ch === '`') { str = ch; continue; }
    if (ch === '(') depth++;
    else if (ch === ')' && --depth === 0) break;
  }
  return src.slice(open, i + 1);
}

/** Source with comments dropped: a comment saying "no INSERT" is not a write. */
const code = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

test('read-only diagnoses stay read-only: no audit in the handler, no write in what builds the answer', () => {
  for (const [key, { modules }] of Object.entries(READ_ONLY)) {
    const [file, method, path] = key.split(':') as [string, string, string];
    expect(method).toBe('GET');
    const body = getHandler(readFileSync(join(DIR, file), 'utf8'), path);
    expect(body, `${key} no longer exists: remove it from READ_ONLY`).not.toBeNull();
    expect(/\b(audit|auditRaw|writeAudit)\s*\(/.test(body!), `${key} audits: a polled read must not`).toBe(false);
    for (const m of modules) {
      const src = code(readFileSync(join(DIR, m), 'utf8'));
      expect(/\.(insert|update|delete)\s*\(/.test(src), `${m} calls a drizzle write`).toBe(false);
      expect(/\b(INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b/i.test(src), `${m} runs write SQL`).toBe(false);
      expect(/\bensureGateway\s*\(/.test(src), `${m} may reassign the gateway (ensureGateway writes)`).toBe(false);
    }
  }
});
