// GET, PUT and DELETE /v1/apps/:id/alerts: what an app's owner is alerted about,
// how each alert stands, and the ones that fired.

import { Hono } from 'hono';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../db/client';
import type { AuthCtx } from '../../auth';
import { audit } from '../../audit';
import { canCall, canMail, told } from '../../apps/alertNotify';
import { ALERT_KINDS, FOR_MINUTES, changeRule, isAlertKind, isDefault, ruleOf } from '../../apps/alertRules';
import { PreviewRefused, liveRelease } from '../../apps/deploys';
import { appAlertEvents, appAlertState, type AppAlertKind } from '../../apps/schema';
import type { AppRow } from '../../apps/state';
import { gate, loadApp, refusals } from '../apps';

const EVENTS = 50;
const NO_APP = { error: 'app not found' };

const Common = { on: z.boolean(), email: z.boolean(), webhook: z.boolean() };
const Lasting = { ...Common, for_minutes: z.literal([...FOR_MINUTES]) };
const Level = z.strictObject({ ...Lasting, threshold: z.number().min(1).max(100) }).partial();
const CHANGE = {
  app_down: z.strictObject(Lasting).partial(),
  deploy_failed: z.strictObject(Common).partial(),
  cpu: Level, memory: Level, disk: Level,
} satisfies Record<AppAlertKind, z.ZodType>;

const eventView = (e: typeof appAlertEvents.$inferSelect) => ({
  id: e.id, kind: e.kind, ref: e.ref, fired_at: e.firedAt, resolved_at: e.resolvedAt,
  // Null while it lasts; otherwise why it is over.
  resolution: e.resolution, value: e.value, limit: e.threshold, detail: e.detail,
  notices: told(e),
});

/** Each alert of the app with how it stands. `no_data`: nothing has been measured yet to judge by. */
async function alertsOf({ id: appId, alerts: settings, currentDeploymentId }: AppRow, kinds: AppAlertKind[]) {
  const [open, states] = await Promise.all([
    db.select().from(appAlertEvents).where(and(eq(appAlertEvents.appId, appId), isNull(appAlertEvents.resolvedAt))).orderBy(desc(appAlertEvents.firedAt)),
    db.select().from(appAlertState).where(eq(appAlertState.appId, appId)),
  ]);
  return kinds.map((kind) => {
    const { on, threshold, for_minutes, email, webhook } = ruleOf(settings, kind);
    const fired = open.find((e) => e.kind === kind), seen = states.find((s) => s.kind === kind);
    // Of deploys there is nothing to say before the first that went live.
    const known = kind === 'deploy_failed' ? !!currentDeploymentId : !!seen && seen.state !== 'unsure';
    return {
      kind, on, is_default: isDefault(settings, kind), threshold, unit: threshold === null ? null : '%', for_minutes, email, webhook,
      ...(!on ? { state: 'off', since: null } : fired ? { state: 'firing', since: fired.firedAt }
        : known ? { state: 'ok', since: seen?.state === 'ok' ? seen.since : null } : { state: 'no_data', since: null }),
      value: on ? fired?.value ?? null : null,
    };
  });
}

async function change(c: any, patch: (kind: AppAlertKind) => Promise<z.infer<(typeof CHANGE)[AppAlertKind]> | null>) {
  const g = gate(c); if (g) return g;
  const { app } = await loadApp(c);
  if (!app) return c.json(NO_APP, 404);
  // Not an act() (deploys.ts), which refuses it by itself.
  if (app.previewOf) throw new PreviewRefused();
  const kind = c.req.param('kind');
  if (!isAlertKind(kind)) return c.json({ error: `no such alert; there are ${ALERT_KINDS.join(', ')}`, code: 'not_found' }, 404);
  const to = await patch(kind);
  const settings = await changeRule(app, kind, to);
  if (!settings) return c.json(NO_APP, 404);
  await audit(c, to ? 'app.alert.update' : 'app.alert.reset', { resourceType: 'app', resourceId: app.id, metadata: { kind, ...to }, sync: true });
  return c.json((await alertsOf({ ...app, alerts: settings }, [kind]))[0]);
}

export const appAlertsRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .get('/:id/alerts', async (c) => {
    const g = gate(c); if (g) return g;
    // A filter that is not there would be read as one that found everything.
    const [unknown] = Object.keys(c.req.query());
    if (unknown !== undefined) return c.json({ error: `unknown parameter ${unknown}`, code: 'bad_request' }, 400);
    const { app } = await loadApp(c);
    if (!app) return c.json(NO_APP, 404);
    // Nobody is alerted about a preview, and a static site has no VM to be down, or full.
    const kinds: AppAlertKind[] = app.previewOf ? [] : (await liveRelease(app))?.siteId ? ['deploy_failed'] : ALERT_KINDS;
    const [alerts, events, webhook] = await Promise.all([
      alertsOf(app, kinds),
      db.select().from(appAlertEvents).where(eq(appAlertEvents.appId, app.id)).orderBy(desc(appAlertEvents.firedAt), desc(appAlertEvents.id)).limit(EVENTS),
      canCall(app.orgId),
    ]);
    return c.json({ alerts, events: events.map(eventView), channels: { email: canMail(), webhook } });
  })
  .put('/:id/alerts/:kind', (c) => refusals(c, () => change(c, async (kind) => CHANGE[kind].parse(await c.req.json().catch(() => null)))))
  .delete('/:id/alerts/:kind', (c) => refusals(c, () => change(c, async () => null)));
