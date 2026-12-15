// POST /internal/admin/orgs/:orgId/images/prebuild — AN OPERATOR BUILDS AN ORG'S INLINE IMAGE TEMPLATE AHEAD OF ITS FIRST CREATE.
//
// A sandbox create from an image (`image: {base_image}`) resolves the image to the
// org's own inline template in the region that makes the sandbox (api/templates.ts
// resolveImageSpecToTemplate: `inline-<spec hash>`, org-scoped, one per region,
// inlineTemplateName). When an org's image creates start landing in a region it
// never built that image in (an operator grants imageCreatesFollowPlacement, or
// regions), its first create there waits for the build (66 s p50 uncached on Dev,
// answered 503 image_build_pending and retried). An operator holds no key of the
// org's and must not mint one, so this route makes the same resolve call with an
// org-scoped caller (role org, no key, no user): the template it leaves is
// exactly the one the org's region-less image create resolves.
//
// Body: {"image": "<ref>", "region"?: "<public region>", "wait_s"?: 0..60, "rebuild"?: true}.
//   - The build runs in THIS control plane's region (build hosts and the inline
//     name are this region's). A region another control plane serves is refused
//     with 409 wrong_region and that region's API origin: call it there.
//   - The spec is {base_image, steps: []}, the one a create sends with only
//     `image.base_image` (no steps, entrypoint or ready_cmd: those change the hash).
//   - The image must be pullable anonymously (registryProbe.ts): Platinum holds no
//     registry credentials for any org, so a private image would fail on the host.
//     Refused 422 image_not_public; 503 image_check_unavailable when the registry
//     could not be asked. A floating tag is refused 400, as on a create.
//   - The org must be granted the region (else its creates there are refused, so
//     a build would be paid for nothing: 403 region_not_enabled), and pass the
//     create's credit gate (a deleted, suspended or unfunded org is refused).
//   - A build of this image that FAILED is answered 422 image_build_failed with
//     its log tail, never rebuilt by a poll (each rebuild is a billed build);
//     `"rebuild": true` drops it and builds again.
// Answers: 200 {state: ready} with the template id (already built: idempotent;
// a second call never starts a second build); 202 {state: building} with the id
// while it builds (call again to poll: 200 once ready). `started` says whether
// this call admitted a build of the current name (a previous guest contract's
// ready build may be the id answered while it builds). Every call is audited
// (template.prebuild), refusals included; an org that does not exist is
// recorded without an org (the audit row's foreign key). Operator only.
import { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { AuthCtx } from '../auth';
import { actorTypeOf, auditRaw } from '../audit';
import { creditGateBlockReason } from '../billingGate';
import { db } from '../db/client';
import { templates } from '../db/schema';
import { bauthOrganization } from '../auth/schema';
import { PT_REGION } from '../cpRegion';
import { servedHere } from '../crossRegionProxy';
import { orgMayUseRegion } from '../config';
import { floatingImageRefusal } from '../imageTag';
import { imageRefZ } from '../imageRef';
import { isOrgTombstoned } from '../orgTombstone';
import { anonymousPull, type PullAnswer } from '../registryProbe';
import { apiOriginForRegion, isPublicRegion, normalizeToPublicRegion, publicRegionForDatacenter } from '../regions';
import { suspendServerIdleTimeout } from '../responseStream';
import {
  INLINE_BUILD_LOG_TAIL_CHARS, InlineBuildFailedError, InlineBuildPendingError, InlineSpecRejectedError,
  readInlineTemplate, resolveImageSpecToTemplate,
} from './templates';

/** The longest a call may wait for the build: with the registry check (PROBE_DEADLINE_MS) it stays under the edge's 100 s. */
export const PREBUILD_WAIT_MAX_S = 60;

const Body = z.object({
  image: imageRefZ,
  region: z.string().min(1).max(64).optional(),
  wait_s: z.number().int().min(0).max(PREBUILD_WAIT_MAX_S).optional(),
  rebuild: z.boolean().optional(),
}).strict();

export type PrebuildDeps = {
  pull: (ref: string) => Promise<PullAnswer>;
  resolve: typeof resolveImageSpecToTemplate;
  /** This control plane's public region, or null on a single-region deployment. */
  hereRegion: () => string | null;
  creditGate: (orgId: string) => Promise<string | null>;
};
const DEPS: PrebuildDeps = {
  pull: (ref) => anonymousPull(ref),
  resolve: resolveImageSpecToTemplate,
  hereRegion: () => (PT_REGION ? publicRegionForDatacenter(PT_REGION) ?? PT_REGION : null),
  creditGate: (orgId) => creditGateBlockReason(orgId),
};

/** The caller a create of `orgId` resolves its image with: the org itself, no key, no user. */
export function orgBuildCaller(orgId: string): AuthCtx {
  return { role: 'org', orgId, apiKeyId: null };
}

const CREDIT_REFUSAL: Record<string, [number, string]> = {
  org_deleted: [410, 'organization_deleted'],
  org_suspended: [403, 'organization_suspended'],
  insufficient_credits: [402, 'insufficient_credits'],
};

export function makeAdminImagePrebuildRoute(deps: PrebuildDeps = DEPS) {
  return new Hono<{ Variables: { auth: AuthCtx } }>().post('/orgs/:orgId/images/prebuild', async (c) => {
    const auth = c.get('auth');
    if (auth?.role !== 'admin') return c.json({ error: 'admin only', code: 'forbidden' }, 403);
    const orgId = c.req.param('orgId');
    // An audit row names only an organization that exists (its foreign key): known once it has been read.
    let orgKnown = false;
    const record = (status: 'ok' | 'denied' | 'error', metadata: Record<string, unknown>, resourceId: string) => auditRaw({
      orgId: orgKnown ? orgId : null, apiKeyId: auth.apiKeyId ?? null, action: 'template.prebuild', resourceType: 'template', resourceId,
      actorUserId: auth.userId ?? null, actorType: actorTypeOf(auth), status,
      metadata: { ...metadata, target_org: orgId, actor_role: auth.role, cp_region: deps.hereRegion() },
    }, { sync: true }).catch((e) => console.warn(`[prebuild] audit for ${orgId}: ${(e as Error).message}`));
    const refuse = async (status: number, code: string, error: string, extra: Record<string, unknown> = {}, image?: string) => {
      await record('denied', { code, image: image ?? null, ...extra }, image ?? orgId);
      return c.json({ error, code, ...extra }, status as any);
    };

    const [org] = await db.select({ id: bauthOrganization.id }).from(bauthOrganization).where(eq(bauthOrganization.id, orgId)).limit(1);
    if (!org) return refuse(404, 'org_not_found', `no organization ${orgId}`);
    orgKnown = true;

    let body: z.infer<typeof Body>;
    try { body = Body.parse(await c.req.json()); }
    catch (e) { return refuse(400, 'bad_request', `body must be {"image": "<ref>", "region"?: "<region>", "wait_s"?: 0..${PREBUILD_WAIT_MAX_S}, "rebuild"?: true}: ${(e as Error).message.slice(0, 300)}`); }
    const image = body.image;
    if (await isOrgTombstoned(orgId)) return refuse(410, 'organization_deleted', `organization ${orgId} has been deleted`, {}, image);

    // The build is this control plane's: its hosts, its inline name.
    const here = deps.hereRegion();
    const asked = body.region ? normalizeToPublicRegion(body.region) : null;
    if (body.region && (!asked || !isPublicRegion(asked))) return refuse(400, 'bad_request', `unknown region '${body.region}'`, {}, image);
    if (asked && !servedHere(asked)) {
      return refuse(409, 'wrong_region', `region '${asked}' is built by its own control plane: send this call to ${apiOriginForRegion(asked)}`,
        { region: asked, api_url: apiOriginForRegion(asked) }, image);
    }
    const region = asked ?? here;
    // Its creates there would be refused: a build would be paid for and never used.
    if (region && !orgMayUseRegion(orgId, region)) {
      return refuse(403, 'region_not_enabled', `region '${region}' is not enabled for organization ${orgId}: grant it first (limits.org_overrides[org].regions)`, { region }, image);
    }
    const blocked = await deps.creditGate(orgId).catch(() => null);
    if (blocked && CREDIT_REFUSAL[blocked]) {
      const [status, code] = CREDIT_REFUSAL[blocked];
      return refuse(status, code, `organization ${orgId} may not build now (${blocked}), as its own create could not`, {}, image);
    }

    const floating = floatingImageRefusal(image);
    if (floating) return refuse(400, floating.code, floating.error, { rejected: image }, image);

    const waitMs = (body.wait_s ?? 0) * 1000;
    // The registry check (PROBE_DEADLINE_MS) and a held wait together outlive the server's 60 s idle timeout:
    // suspend it, as the create's inline build does, for every answer from here.
    const restoreIdle = waitMs > 0 ? suspendServerIdleTimeout(c.env, c.req.raw) : () => {};
    try {
    const pull = await deps.pull(image);
    if (pull.public === false) {
      return refuse(422, 'image_not_public', `${pull.reason}. Platinum holds no registry credentials for any organization, so a build host could not pull it.`, { image, registry_status: pull.status }, image);
    }
    if (pull.public === null) return refuse(503, 'image_check_unavailable', `could not confirm an anonymous pull of ${image}: ${pull.reason}`, { image, retryable: true }, image);

    // Exactly the spec a create sends with only image.base_image, resolved as that org. Read first: a failed build
    // is answered, not rebuilt by a poll (resolve drops a failed row and builds again).
    const caller = orgBuildCaller(orgId);
    const spec = { base_image: image, steps: [] } as Parameters<typeof resolveImageSpecToTemplate>[0];
    const read = await readInlineTemplate(spec, caller, 'off');
    const before = read.row;
    if (before?.state === 'failed' && !body.rebuild) {
      const tail = (before.buildLogs ?? '').slice(-INLINE_BUILD_LOG_TAIL_CHARS);
      await record('denied', { image, region, code: 'image_build_failed', name: before.name }, before.id);
      return c.json({
        error: 'the last build of this image for this organization failed; send "rebuild": true to build it again',
        code: 'image_build_failed', template_id: before.id, build_logs: tail, retryable: false,
      }, 422);
    }
    const started = !before || before.state === 'failed';
    let templateId: string, built: boolean, pending = false;
    try {
      ({ templateId, built } = await deps.resolve(spec, caller, { waitTimeoutMs: waitMs, read: Promise.resolve(read) }));
      // waitMs 0: a build just admitted, or joined, is still building.
      pending = built && waitMs === 0;
    } catch (e) {
      if (e instanceof InlineBuildPendingError) { templateId = e.templateId; built = true; pending = true; }
      else if (e instanceof InlineBuildFailedError) {
        await record('error', { image, region, outcome: 'failed', host_lost: e.hostLost }, e.templateId);
        // A lost build host is ours, and worth another call (as the create answers it); a failed image is not.
        return c.json({ error: 'the image build failed', code: e.hostLost ? 'image_build_unavailable' : 'image_build_failed', template_id: e.templateId, build_logs: e.buildLogs, retryable: e.hostLost }, e.hostLost ? 503 : 422);
      } else if (e instanceof InlineSpecRejectedError) {
        await record('denied', { image, region, code: e.body.code ?? null }, image);
        return c.json(e.body, e.status as any);
      } else {
        const message = (e as Error).message;
        const quota = /quota/i.test(message);
        await record('error', { image, region, error: message.slice(0, 300) }, image);
        return c.json({
          error: quota ? 'the organization is at its template quota' : 'the build could not start',
          code: quota ? 'template_quota_exceeded' : 'image_build_unavailable', detail: message.slice(0, 500), retryable: !quota,
        }, quota ? 409 : 503);
      }
    }
    const [row] = await db.select({ name: templates.name, state: templates.state, capture: templates.capture })
      .from(templates).where(and(eq(templates.id, templateId), eq(templates.orgId, orgId))).limit(1);
    // On a regional control plane a fresh row may not have reached this region's replica yet: it is building.
    const state = pending || !row ? (pending ? 'building' : 'ready') : row.state;
    const out = {
      template_id: templateId, org_id: orgId, image, region, name: row?.name ?? read.key.name, state,
      capture: row?.capture ?? null, started,
      ...(state === 'ready' ? {} : { poll: 'send the same call again: 200 with state ready once built' }),
    };
    await record('ok', { image, region, state, started, name: out.name }, templateId);
    return c.json(out, state === 'ready' ? 200 : 202);
    } finally {
      restoreIdle(false);
    }
  });
}

export const adminImagePrebuildRoute = makeAdminImagePrebuildRoute();
