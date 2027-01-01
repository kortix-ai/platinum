// app.deploy_succeeded and app.deploy_failed: how a deploy ended, for whoever waits for it.
//
// Nothing about it is stored. The worker asks on every step of a release that has ended, so one whose control plane
// died right after the switch is told of by the next. The delivery's id is made of the release and the webhook
// (deliverOnce), so however often it is asked, each webhook gets one.
//
// Only what somebody deployed: not the release that starts an app again on what it ran (a recovery, a restart), nor one
// that was cancelled or replaced while it waited.
import { encodeTime } from 'ulid';
import { appUrl } from '../appDomain';
import { deliverOnce, subscribersOf } from '../webhookEmitter';
import { errorOf } from './deploys';
import { served, type AppRow, type DeploymentRow } from './state';

/** Told of no later than this after it ended: a delivery is deleted after 30 days, and would be made anew after that. */
const TELL_MS = 60 * 60_000;

/** False: it could not be written down, ask again. An app never waits for its webhooks, so this does not throw. */
export async function tellDeployEnded(d: DeploymentRow, app: AppRow): Promise<boolean> {
  const ok = served(d);
  if (!ok && d.status !== 'failed') return true;
  if (d.restoreOf && !d.rollbackOf) return true;
  const at = d.finishedAt;
  if (!at || Date.now() - at.getTime() > TELL_MS) return true;
  const event = ok ? 'app.deploy_succeeded' as const : 'app.deploy_failed' as const;
  try {
    // A webhook made since does not hear of what was before it. Its id begins with its time.
    const to = (await subscribersOf(d.orgId, event)).filter((id) => id.slice('wh_'.length) < encodeTime(at.getTime() + 1, 10));
    if (to.length) await deliverOnce(to, d.orgId, event, view(d, app), d.id, at);
    return true;
  } catch (e: any) {
    console.warn(`[apps] webhooks of ${d.id}: ${e?.message ?? e}`);
    return false;
  }
}

function view(d: DeploymentRow, app: AppRow): Record<string, unknown> {
  const failed = served(d) ? null : errorOf(d);
  return {
    app_id: app.id, app_name: app.name ?? app.slug, preview_of: app.previewOf, url: app.accessMode === 'none' ? null : appUrl(app.slug) || null,
    deployment_id: d.id, seq: d.seq, trigger: d.trigger, commit: d.commit && { sha: d.commit.sha, branch: d.commit.branch },
    started_at: d.startedAt?.toISOString() ?? null, finished_at: d.finishedAt!.toISOString(),
    error: failed && { code: failed.code, step: failed.step, message: failed.message, hint: failed.hint },
  };
}
