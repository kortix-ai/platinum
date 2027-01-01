'use client';

// An app's alerts: one switch for each kind, what sets it off and who is told, and the times one went off.

import { useState, type FormEvent } from 'react';
import { BellSimple, BellSlash, CheckCircle, EnvelopeSimple, MinusCircle, WarningCircle, WebhooksLogo } from '@phosphor-icons/react';
import { InlineError } from '@/components/inline-error';
import { PlatinumSelect } from '@/components/platinum-select';
import { Switch } from '@/components/base/switch';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/choice';
import { Skeleton, Status } from '@/components/ui/feedback';
import { Field } from '@/components/ui/field';
import { NumberField } from '@/components/ui/number-input';
import {
  ALERT_MINUTES, alertEnded, alertForm, alertKind, alertPatch, alertProblem, alertRule, alertTold, alertValue, appsHref, errText, runsInVm, withAlert,
  type AlertForm, type App, type AppAlert, type AppAlertEvent, type AppAlerts,
} from '@/lib/apps';
import { Ago, Blank, LoadError, StaleNote, useApps, useDraft, useLive, type Change } from './parts';

type Channels = NonNullable<AppAlerts['channels']>;

export function Alerts({ app }: { app: App }) {
  const { api } = useApps();
  const { data, error, reload, change } = useLive<AppAlerts>(`alerts:${app.id}`, () => api.get(`/v1/apps/${app.id}/alerts`, { quiet: true }), () => 15_000);
  const [editing, setEditing] = useState('');
  if (!data) {
    if (!error) return <div className="ap-stack ap-form-wide" role="status" aria-label="Loading"><Skeleton height={180} /><Skeleton height={120} /></div>;
    return error.status === 404   // an API from before alerts, or in the middle of an update
      ? <Blank icon={<BellSimple size={28} />} title="Alerts are not available right now" action={<Button onClick={reload}>Try again</Button>} />
      : <LoadError what="the alerts" error={error} retry={reload} />;
  }
  // A preview has none: it comes and goes with its pull request.
  if (!data.alerts.length) return <Blank icon={<BellSimple size={28} />} title="This app has no alerts" />;
  return (
    <div className="ap-stack ap-form-wide">
      <section>
        <div className="ap-hrow"><h2 className="ap-h">Alerts</h2></div>
        {error && <StaleNote error={error} retry={reload} />}
        <ul className="ap-rows">
          {data.alerts.map((a) => <AlertRow key={a.kind} a={a} base={`/v1/apps/${app.id}/alerts/${a.kind}`} channels={data.channels ?? {}} change={change} open={editing === a.kind} setOpen={(on) => setEditing(on ? a.kind : '')} />)}
        </ul>
      </section>
      <section>
        <div className="ap-hrow"><h2 className="ap-h">History</h2></div>
        {data.events.length
          ? <ul className="ap-rows">{data.events.map((e) => <EventRow key={e.id} e={e} app={app} />)}</ul>
          : <p className="ap-nodata">No alert has gone off.</p>}
      </section>
    </div>
  );
}

function AlertRow({ a, base, channels, change, open, setOpen }: { a: AppAlert; base: string; channels: Channels; change: Change<AppAlerts>; open: boolean; setOpen: (on: boolean) => void }) {
  const { api, ui } = useApps();
  const [busy, setBusy] = useState(false);
  const form = useDraft<AlertForm>(change);
  const send = (body: object) => api.put(base, JSON.stringify(body), { quiet: true, headers: { 'content-type': 'application/json' } });
  const rule = alertRule(a), told = [a.email && channels.email !== false && 'Email', a.webhook && channels.webhook !== false && 'Webhook'].filter(Boolean);
  const toggle = async (on: boolean) => {
    if (busy) return;
    setBusy(true);
    try { await change(() => send({ on }), withAlert); } catch (e) { ui.toast.error(errText(e)); }
    setBusy(false);
  };
  const close = () => { form.edit(null); setOpen(false); };
  const f = form.draft ?? alertForm(a);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (form.saving) return;
    const problem = alertProblem(a, f), body = alertPatch(a, f);
    if (problem) form.refuse(problem);
    else if (!Object.keys(body).length || await form.save(() => send(body), withAlert)) close();
  };
  const reset = async () => { if (!form.saving && await form.save(() => api.del(base, { quiet: true }), withAlert)) close(); };
  return (
    <li className="ap-alert" data-open={open || undefined}>
      <div className="ap-alert-row">
        <Switch checked={a.on} onCheckedChange={toggle} aria-label={rule} aria-busy={busy || undefined} className="hit-area-[12px]" />
        <span className="ap-row-main">
          <span className="ap-alert-rule">{rule}</span>
          {a.on && <span className="ap-meta">
            {told.includes('Email') && <span className="ap-meta-item"><EnvelopeSimple size={14} aria-hidden />Email</span>}
            {told.includes('Webhook') && <span className="ap-meta-item"><WebhooksLogo size={14} aria-hidden />Webhook</span>}
            {!told.length && 'Shown here only'}
          </span>}
        </span>
        {a.on && <AlertState a={a} />}
        <Button size="sm" aria-expanded={open} aria-label={`Edit ${rule}`} onClick={() => (open ? close() : setOpen(true))}>Edit</Button>
      </div>
      {open && (
        <form className="ap-alert-form" onSubmit={save} noValidate aria-label={rule}>
          <div className="ap-alert-fields" inert={form.saving}>
            {a.threshold != null && <Field label={`Above (${alertKind(a.kind).unit ?? a.unit ?? ''})`}><NumberField value={f.threshold} min={alertKind(a.kind).min} max={alertKind(a.kind).max} step={alertKind(a.kind).step} onChange={(e: any) => form.edit({ ...f, threshold: e.target.value })} /></Field>}
            {a.for_minutes != null && (
              <Field label="For">
                <PlatinumSelect className="input w-full" value={String(f.for_minutes)} onChange={(e) => form.edit({ ...f, for_minutes: Number(e.target.value) })}>
                  {ALERT_MINUTES.map((m) => <option key={m} value={String(m)}>{m} min</option>)}
                </PlatinumSelect>
              </Field>
            )}
            <fieldset className="ap-alert-tell">
              <legend className="ui-label">Tell me by</legend>
              {channels.email !== false && <Checkbox label="Email" checked={f.email} onChange={(e) => form.edit({ ...f, email: e.target.checked })} />}
              {channels.webhook !== false ? <Checkbox label="Webhook" checked={f.webhook} onChange={(e) => form.edit({ ...f, webhook: e.target.checked })} /> : <a className="ap-link" href="#webhooks">Add a webhook</a>}
            </fieldset>
          </div>
          {alertKind(a.kind).note && <p className="ui-help">{alertKind(a.kind).note}</p>}
          <InlineError msg={form.err} busy={form.saving} alert className="" />
          <div className="ap-alert-act">
            <Button type="submit" variant="accent" size="sm" loading={form.saving}>Save</Button>
            <Button size="sm" disabled={form.saving} onClick={close}>Cancel</Button>
            {a.is_default === false && <Button size="sm" variant="ghost" disabled={form.saving} onClick={reset}>Reset to default</Button>}
          </div>
        </form>
      )}
    </li>
  );
}

function AlertState({ a }: { a: AppAlert }) {
  if (a.state === 'firing') return <Status tone="danger">Alerting{a.value != null && `, reached ${alertValue(a.kind, a.value)}`}</Status>;
  return a.state === 'ok' ? <Status tone="ok">OK</Status> : <Status>No recent data</Status>;   // fine only when the API says so
}

function EventRow({ e, app }: { e: AppAlertEvent; app: App }) {
  const release = e.kind === 'deploy_failed' ? app.deployments?.find((d) => d.id === e.ref) : undefined;
  const open = !e.resolved_at, told = alertTold(e), Ended = e.resolution === 'recovered' ? CheckCircle : MinusCircle;
  const over = [e.value != null && alertValue(e.kind, e.value), e.limit != null && `limit ${alertValue(e.kind, e.limit)}`].filter(Boolean).join(', ');
  return (
    <li className="ap-event">
      {open ? <WarningCircle size={18} weight="fill" aria-hidden className="ap-danger" /> : <Ended size={18} aria-hidden className="ap-muted" />}
      <span className="ap-row-main">
        <span className="ap-alert-rule">{alertKind(e.kind).label}{release && ` #${release.seq}`}</span>
        {(over || e.detail) && <span className="ap-event-why">{[over, e.detail].filter(Boolean).join('. ')}</span>}
        {(told.email || told.webhook || told.nobody) && <span className="ap-meta">
          {told.email && <span className="ap-meta-item"><EnvelopeSimple size={14} aria-hidden />{told.email}</span>}
          {told.webhook && <span className="ap-meta-item"><WebhooksLogo size={14} aria-hidden />{told.webhook}</span>}
          {told.nobody && <span className="ap-meta-item"><BellSlash size={14} aria-hidden />{told.nobody}</span>}
        </span>}
      </span>
      <span className="ap-event-for tabular-nums">{alertEnded(e)}</span>
      <span className="ap-row-age"><Ago at={e.fired_at} /></span>
      <span className="ap-event-act">
        {release ? <a className="ap-link" href={appsHref({ page: 'deployment', id: app.id, deployment: release.id })}>View deployment</a>
          : open && e.kind !== 'deploy_failed' && runsInVm(app) && <a className="ap-link" href={appsHref({ page: 'app', id: app.id, tab: 'logs' })}>View logs</a>}
      </span>
    </li>
  );
}
