// The in-VM agent's own control surface — GET /v1/sandboxes/:id/agent and
// POST /v1/sandboxes/:id/agent/upgrade.
//
// The guest has been able to describe itself (`agent_info`) and replace its own
// binary in place (`agent_upgrade`) for a while, and both are live-verified on a
// real VM. Nothing could DRIVE either: invmAgent.ts exported agentInfo() with no
// caller anywhere in the tree, and there was no agentUpgrade() at all. So the
// platform shipped an upgrade mechanism it could not invoke — the only way to
// move a fleet of running boxes onto a fixed agent was to rebuild the template
// and destroy every sandbox built from the old one. These two routes are that
// missing half.
//
// ── WHY THIS IS AN OPERATOR SURFACE, NOT A TENANT ONE ──────────────────────
// `agent_upgrade` installs a caller-named file as PID 1 of the guest. The agent
// is the thing that enforces everything inside the box — it terminates the vsock
// control channel, it is what the host trusts to answer for this sandbox, and it
// holds the sealed credential material leased for the box. A tenant able to swap
// it is a tenant able to replace the enforcement point with a binary of their
// choosing and keep the control plane talking to it as though nothing changed.
// Sandbox contents are the tenant's; the agent is NOT part of the contents.
//
// So both routes are gated on the platform-operator role, and the gate lives in
// THIS file rather than in a middleware. That is not belt-and-braces, it is the
// only place it works: sandboxesRoute (which mounts this file) is reached by
// four dispatch planes, two of which — the apps rollout loopback and the apps
// route loopback — run no scope gate at all, and requiredScope() grades
// everything under /v1/sandboxes/… as `sandboxes:read|write`. A `sandbox:<id>`
// key, i.e. the credential handed to the agent INSIDE the box, satisfies that
// grading. Same trap api/sandboxSecrets.ts documents, same answer: re-run the
// real check in the handler, where it cannot be routed around.
//
// ── THE REPLY THAT ARRIVES BEFORE THE PROCESS IMAGE CHANGES ────────────────
// The guest writes the upgrade reply, waits 50ms, then execve()s itself — which
// closes the connection the reply just went out on. Two consequences the POST
// handler is built around:
//
//   1. a dropped connection immediately AFTER a successful reply is success, and
//      must not be reported as an error. That is the normal shape of a working
//      upgrade, not an incident.
//   2. a dropped connection INSTEAD of a reply is genuinely unknown. The bytes
//      may have been lost on a socket the guest closed a moment later, or the
//      agent may have died before answering. Nothing at the transport can tell
//      those apart — so the handler asks the (new) agent afterwards and reports
//      what it actually finds, rather than guessing either way.

import { Hono } from 'hono';
import { z } from 'zod';
import { and, eq } from 'drizzle-orm';
import { db } from '../db/client';
import { sandboxes } from '../db/schema';
import { agentInfo, agentUpgrade, isUnknownOpError } from '../invmAgent';
import { orgScope } from './_helpers';
import { err } from '../apiError';
import { audit } from '../audit';
import type { AuthCtx } from '../auth';

/**
 * The authorization gate for this whole file.
 *
 * `role === 'admin'` is the platform-operator check used by every other
 * sensitive surface in this codebase — the host-fleet routes (api/cluster.ts's
 * requireAdmin) and the money levers (api/admin.ts's per-handler re-assertion).
 * Mirroring it is deliberate: swapping the binary that IS the guest's control
 * plane belongs in the same class as adding a host or moving a balance by hand,
 * and inventing a different predicate for it would be one more gate to keep
 * correct.
 *
 * What it excludes, and why each matters here:
 *   - role 'org' — every tenant credential, including the `sandbox:<id>` key
 *     that lives inside the box and would otherwise pass the route's
 *     `sandboxes:write` grading (see the file header).
 *   - role 'host' — machine credentials on hardware that runs untrusted guests.
 *     They already fail `role === 'admin'` by construction (auth.ts derives the
 *     role fail-closed from the key's scopes), which is exactly the property
 *     this shape buys: no `&& !hostId` to remember.
 *
 * The redundant `auth.hostId` term is kept anyway, for the same reason
 * isCrossOrgActor carries it: it costs nothing and it means a future change to
 * how the 'host' role is derived cannot quietly widen this route.
 *
 * Note this is NOT the cross-org predicate — a logged-in super-admin is admitted
 * and is then scoped to their active org by orgScope() below, matching every
 * other sandbox route. Bare ADMIN_TOKEN keeps its fleet-wide reach.
 */
function requireOperator(c: any): Response | null {
  const auth = c.get('auth') as AuthCtx | undefined;
  if (!auth || auth.role !== 'admin' || auth.hostId) {
    return err(c, 403, 'forbidden',
      'the in-VM agent surface is operator-only — a sandbox credential cannot inspect or replace its own agent');
  }
  return null;
}

/** Guard + load, shared by both routes. Returns the row, or the Response the
 *  caller must return unchanged.
 *
 *  Deliberately NOT loadSbxCached: that memoises the row for a second so a
 *  polling exec loop does not hit Postgres per call, and this is a
 *  once-in-a-fleet-rollout operator action where a stale `state` would be the
 *  only thing between an upgrade and a box that stopped 900ms ago. */
async function loadAgentTarget(c: any): Promise<{ sbx: any; auth: AuthCtx; id: string } | Response> {
  const denied = requireOperator(c);
  if (denied) return denied;
  const auth = c.get('auth') as AuthCtx;
  const id = c.req.param('id');
  const [sbx] = await db.select().from(sandboxes).where(and(
    eq(sandboxes.id, id),
    orgScope(auth, sandboxes),
  )).limit(1);
  if (!sbx || sbx.deletedAt) return err(c, 404, 'sandbox_not_found', 'sandbox not found');
  if (sbx.state !== 'running') {
    return err(c, 409, 'sandbox_not_running',
      `the in-VM agent only answers while the sandbox is running (state: ${sbx.state})`, { state: sbx.state });
  }
  return { sbx, auth, id };
}

/** The guest answered `ok:false`. Turn its error string into the right status.
 *
 *  Mapped by MESSAGE because the wire carries no error codes — the strings come
 *  from hosts/invm-agent/cmd/invm-agent/handoff.go and are matched on a
 *  distinctive fragment, so a reworded message degrades to the 502 default
 *  instead of being mapped to something wrong.
 *
 *  The case that must never be a 500 is `unknown op:`. Nothing is broken there:
 *  the request reached a healthy guest that predates the verb, which is the
 *  outcome for every sandbox built from a template older than the agent that
 *  introduced it — i.e. all of them on the day this ships. Answering 500 would
 *  page an operator for a working system, so it is a 409 that names the fix. */
function agentGuestError(
  c: any,
  op: 'agent_info' | 'agent_upgrade',
  r: { ok?: boolean; error?: string },
): Response {
  const msg = (r.error ?? 'the in-VM agent rejected the request').trim();
  if (isUnknownOpError(r)) {
    return err(c, 409, `${op}_unsupported`,
      op === 'agent_info'
        ? "this sandbox's in-VM agent predates the capability probe, so it cannot describe itself — "
          + 'rebuild the template to get an agent that can. Nothing is wrong with the sandbox.'
        : "this sandbox's in-VM agent predates in-place upgrades, so it cannot be upgraded live — "
          + 'rebuild the template and recreate the sandbox instead. Nothing is wrong with the sandbox.',
      { agent_error: msg });
  }
  // Serialised by the guest's own gate: a second upgrade while one is mid-flight
  // would race two writers onto one handover state file.
  if (msg.includes('upgrade already in progress')) {
    return err(c, 409, 'agent_upgrade_in_progress', msg);
  }
  // Everything the guest checks about the STAGED FILE is the caller's mistake,
  // not a guest fault: a truncated write_file (sha mismatch), a shell script or
  // an HTML error page staged instead of a binary (ELF magic), a build for the
  // wrong architecture or libc (the `--version` probe), or a path that does not
  // name a regular file at all.
  if (/sha256 mismatch|not an ELF binary|not a regular file|version probe|no such file or directory|path required|sha256 required/i.test(msg)) {
    return err(c, 400, 'staged_binary_rejected', msg);
  }
  return err(c, 502, 'guest_error', msg);
}

/** The RPC never got an answer. Separated from agentGuestError because the two
 *  mean opposite things: that one is "the guest considered your request and
 *  refused it", this is "we do not know whether the guest saw it". */
function agentTransportError(c: any, e: any): Response {
  const msg = String(e?.message ?? e);
  if (/timeout|timed out|deadline|abort/i.test(msg)) {
    return err(c, 504, 'guest_timeout', `the in-VM agent did not answer in time: ${msg}`);
  }
  return err(c, 502, 'guest_unreachable', `could not reach the in-VM agent: ${msg}`);
}

/** Lowercase hex, exactly 64 chars. Uppercase is REFUSED rather than folded:
 *  the digest is the caller's own record of the bytes they staged, and quietly
 *  accepting a different spelling of it here would mean the string this API
 *  logged is not the string the caller sent. The guest compares case-insensitively
 *  anyway, so nothing is lost by being strict at the edge. */
const SHA256_RE = /^[0-9a-f]{64}$/;

/** Shape checks on the staging path, NOT a policy allowlist.
 *
 *  Where the binary is staged is the caller's business — the guest copies it
 *  into the install directory itself when the two are on different filesystems,
 *  so no path is privileged and hard-coding one here (a /tmp the next template
 *  mounts differently) would break the first box that disagreed. What is checked
 *  is only what cannot be meant: a relative path (the agent's cwd is not
 *  something a caller can reason about), a NUL byte (the guest's syscalls take
 *  C strings, so it would silently truncate to a DIFFERENT path than the one
 *  reviewed), and an absurd length. */
const UpgradeBody = z.object({
  path: z.string()
    .min(1)
    .max(4096)
    .refine((p) => p.startsWith('/'), 'path must be absolute')
    .refine((p) => !p.includes('\0'), 'path must not contain a NUL byte'),
  sha256: z.string().refine((s) => SHA256_RE.test(s),
    'sha256 must be the 64-character lowercase hex digest of the staged binary'),
});

// Verification budget after the handover. The guest sleeps 50ms before the
// execve and the new image re-adopts the inherited listener, so the window is
// normally a few hundred milliseconds; six attempts 250ms apart covers a slow
// cold box without holding the request open long enough to matter.
const VERIFY_ATTEMPTS = 6;
const VERIFY_DELAY_MS = 250;

/** Re-probe until the agent answers, and report what version came back.
 *
 *  This is how the route says something true about an upgrade rather than
 *  echoing the guest's optimism: the reply is written BEFORE the execve, so an
 *  `ok:true` means "installed and about to hand over", not "handed over". A
 *  failed execve leaves the OLD image serving (deliberately — degraded but alive
 *  beats dead in a guest with no supervisor). The exact running-image digest,
 *  rather than the human version string, proves which image answered. */
async function probeAfterUpgrade(
  sandboxId: string,
  previousVersion: string | null,
  expectedSHA256: string,
): Promise<{ version: string | null; sha256: string | null; changed: boolean; reachable: boolean }> {
  let version: string | null = null;
  let sha256: string | null = null;
  let reachable = false;
  for (let i = 0; i < VERIFY_ATTEMPTS; i++) {
    await Bun.sleep(VERIFY_DELAY_MS);
    try {
      const r = await agentInfo(sandboxId);
      if (r.ok) {
        reachable = true;
        version = r.agent_version ?? null;
        sha256 = r.image_sha256 ?? null;
        if (sha256 === expectedSHA256) {
          return { version, sha256, changed: previousVersion !== null && version !== previousVersion, reachable };
        }
      }
    } catch {
      // Expected mid-execve: the listener is being re-bound. Keep trying —
      // a dial failure here is not evidence of anything yet.
    }
  }
  return { version, sha256, changed: previousVersion !== null && version !== previousVersion, reachable };
}

export const sandboxAgentRoute = new Hono<{ Variables: { auth: AuthCtx } }>()

  // GET /:id/agent — the capability probe, verbatim.
  //
  // `caps` is an unordered set of coarse feature tags and is the field to branch
  // on; `agent_version` is for humans and for telling one build from another
  // across an upgrade, never for feature detection. `uptime_sec` survives an
  // in-place upgrade on purpose (the agent has been up that long; only its image
  // changed), so it is NOT a way to detect that one happened — image_sha256 is.
  .get('/:id/agent', async (c) => {
    const t = await loadAgentTarget(c);
    if (t instanceof Response) return t;
    let r: Awaited<ReturnType<typeof agentInfo>>;
    try { r = await agentInfo(t.sbx.id); }
    catch (e: any) { return agentTransportError(c, e); }
    if (!r.ok) return agentGuestError(c, 'agent_info', r);
    return c.json({
      sandbox_id: t.id,
      agent_version: r.agent_version ?? null,
      image_sha256: r.image_sha256 ?? null,
      caps: r.caps ?? [],
      pid: r.pid ?? null,
      uptime_sec: r.uptime_sec ?? null,
      proc_count: r.proc_count ?? 0,
    });
  })

  // POST /:id/agent/upgrade  {path, sha256}
  //
  // Stage the binary into the guest first (PUT /:id/files, or any other way you
  // can get bytes in there), then name it here. The path is passed through
  // untouched; the digest is what makes staging safe to do over a lossy channel,
  // since a truncated upload is by far the likeliest corruption and the guest
  // refuses on a mismatch rather than installing half a binary.
  //
  // The answer distinguishes three outcomes a single `ok` could not:
  //   200 + verified:true   — the agent came back on the staged binary's digest.
  //   200 + verified:false  — the guest accepted and acknowledged the upgrade,
  //                           but the post-probe has not seen the new version
  //                           yet (still handing over, or an older agent cannot
  //                           report its running-image digest). Nothing is known
  //                           to be wrong.
  //   502 agent_upgrade_unverified — the reply was LOST and the agent is either
  //                           unreachable or still reporting the old version.
  //                           The bytes may well be installed; what is not true
  //                           is that we watched it work.
  .post('/:id/agent/upgrade', async (c) => {
    const t = await loadAgentTarget(c);
    if (t instanceof Response) return t;
    const { sbx, id } = t;

    let body: z.infer<typeof UpgradeBody>;
    try { body = UpgradeBody.parse(await c.req.json()); }
    catch (e: any) { return err(c, 400, 'bad_request', e?.errors?.[0]?.message ?? 'invalid body'); }

    // Probe BEFORE upgrading, for two reasons that both matter later: an agent
    // too old for `agent_info` is too old for `agent_upgrade` (they shipped
    // together), so this turns "old guest" into a 409 without staging anything;
    // and the version it reports is the baseline the post-upgrade probe compares
    // against — without it, a lost reply could never be resolved.
    let before: Awaited<ReturnType<typeof agentInfo>>;
    try { before = await agentInfo(sbx.id); }
    catch (e: any) { return agentTransportError(c, e); }
    if (!before.ok) return agentGuestError(c, 'agent_info', before);
    const previousVersion = before.agent_version ?? null;

    let r: Awaited<ReturnType<typeof agentUpgrade>> | null = null;
    let replyDropped = false;
    let dropReason = '';
    try {
      r = await agentUpgrade(sbx.id, body.path, body.sha256);
    } catch (e: any) {
      // NOT a failure. The guest answers and then execve()s, so losing the
      // connection here is the expected shape of a successful upgrade whose
      // reply did not survive the handover — and it is also what a crash looks
      // like. Resolve it below by asking the agent, not by picking a story.
      replyDropped = true;
      dropReason = String(e?.message ?? e);
    }

    if (r && !r.ok) {
      await audit(c, 'sandbox.agent_upgrade', {
        resourceType: 'sandbox', resourceId: id, status: 'error', sync: true,
        metadata: { path: body.path, sha256: body.sha256, previous_version: previousVersion, agent_error: r.error ?? null },
      });
      return agentGuestError(c, 'agent_upgrade', r);
    }

    const after = await probeAfterUpgrade(sbx.id, previousVersion, body.sha256);
    // The staged binary's version, as the guest read it from `--version` before
    // installing. Null when the reply was lost — hence the fall back to whatever
    // the box reports now.
    const stagedVersion = r?.agent_version ?? null;
    const verified = after.sha256 === body.sha256;

    if (replyDropped && !verified) {
      // The one genuinely ambiguous outcome, reported as ambiguous. Both halves
      // are said out loud because the operator's next step differs: an agent
      // that answers on the old version probably failed its execve (the install
      // may still be on disk, so a VM restart would pick it up), while one that
      // answers nothing at all needs looking at.
      await audit(c, 'sandbox.agent_upgrade', {
        resourceType: 'sandbox', resourceId: id, status: 'error', sync: true,
        metadata: {
          path: body.path, sha256: body.sha256,
          previous_version: previousVersion, observed_version: after.version,
          observed_sha256: after.sha256,
          reply_dropped: true, drop_reason: dropReason,
        },
      });
      return err(c, 502, 'agent_upgrade_unverified',
        after.reachable
          ? `the upgrade reply was lost (${dropReason}) and the agent is still reporting version `
            + `${after.version ?? 'unknown'} — the new binary may be installed but the handover did not take effect`
          : `the upgrade reply was lost (${dropReason}) and the agent has not answered since — `
            + 'it may still be handing over; re-probe GET /agent before retrying',
        { previous_version: previousVersion, observed_version: after.version, observed_sha256: after.sha256, reachable: after.reachable });
    }

    await audit(c, 'sandbox.agent_upgrade', {
      resourceType: 'sandbox', resourceId: id, status: 'ok', sync: true,
      metadata: {
        path: body.path, sha256: body.sha256,
        previous_version: previousVersion,
        agent_version: stagedVersion ?? after.version,
        observed_sha256: after.sha256,
        verified, reply_dropped: replyDropped,
      },
    });
    return c.json({
      ok: true,
      sandbox_id: id,
      previous_version: previousVersion,
      // What the box should now be running: the staged binary's version when the
      // reply survived, otherwise what the post-probe actually observed.
      agent_version: stagedVersion ?? after.version,
      // What the post-probe actually observed, always — kept separate from the
      // field above so a caller can see the difference rather than infer it.
      observed_version: after.version,
      observed_sha256: after.sha256,
      verified,
      reply_dropped: replyDropped,
    });
  });
