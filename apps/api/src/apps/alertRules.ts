// What an app can be alerted about, and what its owner chose (GET /v1/apps/:id/alerts).
//
// An app keeps only what was chosen, in apps.alerts, one entry per kind; the rest
// is the default here. So a default changed here changes it for every app that never
// chose otherwise.

import { and, eq, isNull, sql, type SQL } from 'drizzle-orm';
import { dbGlobal } from '../db/global';
import { apps, type AppAlertKind, type AppAlertSetting, type AppAlertSettings } from './schema';

/** How long trouble may be asked to last before it is told of, in minutes. */
export const FOR_MINUTES = [1, 2, 5, 10, 15, 30] as const;

/** `for_minutes` null: the kind is a moment, not a stretch. `threshold` null: it measures no number. Otherwise in percent. */
const DEFAULTS: Record<AppAlertKind, { on: boolean; for_minutes: number | null; threshold: number | null }> = {
  app_down: { on: true, for_minutes: 2, threshold: null },
  deploy_failed: { on: true, for_minutes: null, threshold: null },
  // How much is too much is the app's own: only its owner turns these on.
  cpu: { on: false, for_minutes: 10, threshold: 90 },
  memory: { on: false, for_minutes: 10, threshold: 90 },
  disk: { on: false, for_minutes: 10, threshold: 80 },
};
export const ALERT_KINDS = Object.keys(DEFAULTS) as AppAlertKind[];
export const isAlertKind = (k: string): k is AppAlertKind => Object.hasOwn(DEFAULTS, k);

export type AlertRule = { on: boolean; threshold: number | null; for_minutes: number | null; email: boolean; webhook: boolean };

/** One alert of an app as it is now, the owner's choice over the default. */
export function ruleOf(settings: AppAlertSettings, kind: AppAlertKind): AlertRule {
  const { on, threshold, for_minutes, email, webhook } = { ...DEFAULTS[kind], email: true, webhook: true, ...settings[kind] };
  return { on, threshold, for_minutes, email, webhook };
}

/** What was before says nothing for the alert as it is set now: when it was last turned on, or asked for another threshold or length of time. */
export const countedFrom = (settings: AppAlertSettings, kind: AppAlertKind): number =>
  Math.max(0, ...[settings[kind]?.on_since, settings[kind]?.changed_at].map((t) => (t ? Date.parse(t) : 0)));

export const isDefault = (settings: AppAlertSettings, kind: AppAlertKind) => Bun.deepEquals(ruleOf(settings, kind), ruleOf({}, kind));

const entryOn = (entry: SQL, kind: AppAlertKind) => sql`coalesce((${entry} ->> 'on')::boolean, ${DEFAULTS[kind].on}::boolean)`;
/** `ruleOf(settings, kind).on`, asked in the database. */
export const isOnSql = (settings: SQL, kind: AppAlertKind) => entryOn(sql`(${settings} -> ${kind}::text)`, kind);

/**
 * Change some fields of one alert, or with null all of them back to the default.
 * One statement on the one entry, so two people changing two alerts, or two fields
 * of one, both get what they asked for. Turning it on is stamped: what failed
 * while it was off is not told of now. So is another threshold or length of time,
 * and both stamps outlive a reset (countedFrom). No part of a release and of no
 * use to the proxy, so updated_at is left alone. Null: the app is gone.
 */
export async function changeRule(app: { id: string; orgId: string }, kind: AppAlertKind, change: Omit<AppAlertSetting, 'on_since' | 'changed_at'> | null): Promise<AppAlertSettings | null> {
  const was = sql`coalesce(${apps.alerts} -> ${kind}::text, '{}'::jsonb)`;
  const next = change ? sql`(${was} || ${JSON.stringify(change)}::text::jsonb)` : sql`(${was} - '{on,threshold,for_minutes,email,webhook}'::text[])`;
  const rule = DEFAULTS[kind], isOn = (entry: SQL) => entryOn(entry, kind);
  const asks = (entry: SQL) => sql`(coalesce((${entry} ->> 'for_minutes')::numeric, ${rule.for_minutes}::numeric), (${entry} ->> 'threshold')::numeric)`;
  const [row] = await dbGlobal.update(apps).set({
    alerts: sql`${apps.alerts} || jsonb_build_object(${kind}::text, (${next}
      || CASE WHEN ${isOn(next)} AND NOT ${isOn(was)} THEN jsonb_build_object('on_since', now()) ELSE '{}'::jsonb END
      || CASE WHEN ${asks(next)} IS DISTINCT FROM ${asks(was)} THEN jsonb_build_object('changed_at', now()) ELSE '{}'::jsonb END))`,
  }).where(and(eq(apps.id, app.id), eq(apps.orgId, app.orgId), isNull(apps.deletedAt))).returning({ alerts: apps.alerts });
  return row?.alerts ?? null;
}
