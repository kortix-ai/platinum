'use client';

// One app: its header, and its tabs, each at its own address.
// A deployment of this app (deployment-page.tsx) renders from here too, so moving between them keeps what is loaded
// and any unsaved edits.

import { useState } from 'react';
import { ArrowClockwise, CaretRight, DotsThree, GitBranch, HeartBreak, MoonStars, Play, Rocket, Stack, Stop, Sun, Terminal, TrendDown, TrendUp } from '@phosphor-icons/react';
import { Alert, Skeleton } from '@/components/ui/feedback';
import { Button } from '@/components/ui/button';
import { Menu, MenuContent, MenuItem, MenuTrigger } from '@/components/ui/menu';
import { GithubMark } from '@/components/github-mark';
import { pullUrl } from '@/lib/appPreviews';
import {
  appsHref, appTabs, errorOf, ERROR_TITLE, fmtSleep, healthOf, isActive, isAsleep, isStarting, releaseTitle, runsInVm, sizeText, sourceLabel, STEP_LABEL, stepsOf, vmsText, whyUnhealthy, withAnswer, type App, type AppsRoute, type AppTab,
} from '@/lib/apps';
import {
  Ago, AppUrl, Blank, CommitMeta, DeployRows, LinkButton, LoadError, NewTab, SourceMark, StaleNote, StateBadge, Trigger, useAppActions, useApps, useDraft, useLive, type AppActions, type Change,
} from './parts';
import { Alerts } from './alerts-page';
import { DeploymentPage } from './deployment-page';
import { Domains, useDomains } from './domains-card';
import { LogView } from './log-view';
import { ObservePage } from './observe-page';
import { PreviewsPage, usePreviews } from './previews-page';
import { Settings, type SettingsDraft } from './settings';
import { UsageCharts } from './usage-charts';
import { Variables, type EnvDraft } from './variables';

const TAB_LABEL: Record<AppTab, string> = { overview: 'Overview', observability: 'Observability', deployments: 'Deployments', previews: 'Previews', logs: 'Logs', alerts: 'Alerts', variables: 'Variables', settings: 'Settings' };

export function AppPage({ route }: { route: Extract<AppsRoute, { id: string }> }) {
  const { api, telemetry = false, previews: hasPreviews = false } = useApps();
  const { data: app, error, reload, change } = useLive<App>(route.id, () => api.get(`/v1/apps/${encodeURIComponent(route.id)}`, { quiet: true }),
    (a) => (a && (a.state === 'deploying' || a.deployments?.some((d) => isActive(d.status))) ? 2500 : 10_000));
  const actions = useAppActions(app, change);
  // Unsaved edits live here, so looking at the logs half way through does not lose them.
  const env = useDraft<EnvDraft>(change), settings = useDraft<SettingsDraft>(change);
  const domains = useDomains(route.id), previews = usePreviews(route.id, hasPreviews && route.page === 'app' && route.tab === 'previews');

  if (!app) {
    if (!error) return <PageSkeleton />;
    return error.status === 404
      ? <Blank icon={<Rocket size={28} />} title="This app does not exist" action={<LinkButton href="#apps">All apps</LinkButton>}>It was deleted, or it belongs to another organization.</Blank>
      : <LoadError what="this app" error={error} retry={reload} />;
  }
  const stale = error && <StaleNote error={error} retry={reload} />;
  if (route.page === 'deployment') return <>{stale}<DeploymentPage key={route.deployment} app={app} id={route.deployment} actions={actions} /></>;

  const tabs = appTabs(app, telemetry, hasPreviews);
  // Logs and Observability are one address for whoever kept the link: an app has one of the two.
  const tab = tabs.find((t) => t === route.tab) ?? (route.tab === 'logs' || route.tab === 'observability' ? tabs.find((t) => t === 'logs' || t === 'observability') : null) ?? 'overview';
  return (
    <div className="ap-page">
      {stale}
      <Header app={app} actions={actions} />
      <nav className="ap-tabs" aria-label="App pages">
        {tabs.map((t) => (
          <a key={t} href={appsHref({ page: 'app', id: app.id, tab: t })} aria-current={t === tab ? 'page' : undefined}>
            {TAB_LABEL[t]}{((t === 'variables' && env.draft) || (t === 'settings' && settings.draft) || (t === 'previews' && previews.form.draft)) && <span className="ap-unsaved" title="Unsaved changes"><span className="sr-only"> (unsaved changes)</span></span>}
          </a>
        ))}
      </nav>
      {tab === 'overview' ? <Overview app={app} actions={actions} change={change} domains={domains} />
        : tab === 'deployments' ? <Deployments app={app} actions={actions} />
          : tab === 'previews' ? <PreviewsPage app={app} previews={previews} setup={!!route.setup} domains={domains.data?.length ?? 0} />
          : tab === 'logs' ? <RuntimeLogs app={app} actions={actions} />
          : tab === 'observability' ? <ObservePage app={app} only={route.tab === 'logs'} vmLog={<RuntimeLogs app={app} actions={actions} />} />
          : tab === 'alerts' ? <Alerts key={app.id} app={app} />
            : tab === 'variables' ? <Variables app={app} form={env} />
              : <Settings app={app} form={settings} change={change} />}
    </div>
  );
}

type Crumb = { label: string; href?: string };
/** The way to an app: that of a preview leads through the app it is of. `here`: it ends there. */
export function appCrumbs(app: App, here = false): Crumb[] {
  const of = app.preview_of, href = here ? undefined : appsHref({ page: 'app', id: app.id, tab: 'overview' });
  if (!of) return [{ label: 'Apps', href: '#apps' }, { label: app.slug, href }];
  return [{ label: 'Apps', href: '#apps' }, { label: of.app_slug ?? 'Deleted app', href: appsHref({ page: 'app', id: of.app_id, tab: 'overview' }) },
    { label: 'Previews', href: appsHref({ page: 'app', id: of.app_id, tab: 'previews' }) }, { label: `#${of.pull_request}`, href }];
}
export function Crumbs({ items }: { items: Crumb[] }) {
  return (
    <nav aria-label="Breadcrumb" className="ap-crumbs">
      {items.map((it, i) => <span key={i}>{i > 0 && <span aria-hidden className="ap-crumb-sep">/</span>}{it.href ? <a href={it.href} className="hit-area-y-3">{it.label}</a> : <span aria-current="page">{it.label}</span>}</span>)}
    </nav>
  );
}

function Header({ app, actions }: { app: App; actions: AppActions }) {
  const { busy } = actions;
  const inFlight = app.deployments?.find((d) => isActive(d.status));
  const up = !!app.currentDeploymentId && app.state !== 'stopped';
  const canDeploy = !!sourceLabel(app.source), own = !app.preview_of, pull = pullUrl(app);
  return (
    <header className="ap-head">
      <div className="min-w-0">
        <Crumbs items={appCrumbs(app, true)} />
        <div className="ap-title"><h1>{app.name || app.slug}</h1><StateBadge app={app} /></div>
        <AppUrl app={app} className="ap-url" />
      </div>
      <div className="ap-actions">
        {pull && <LinkButton href={pull} target="_blank" rel="noopener noreferrer"><GithubMark size={16} />Pull request<NewTab /></LinkButton>}
        {app.state === 'stopped' && own && <Button variant="accent" loading={busy === 'start'} disabled={!!busy} onClick={actions.start}><Play aria-hidden />Start</Button>}
        {inFlight
          ? <LinkButton href={appsHref({ page: 'deployment', id: app.id, deployment: inFlight.id })}><Rocket aria-hidden />View deployment</LinkButton>
          : canDeploy && <Button variant={up || app.state === 'stopped' ? 'secondary' : 'accent'} loading={busy === 'deploy'} disabled={!!busy} onClick={actions.deploy}><Rocket aria-hidden />{app.deployments?.length ? 'Redeploy' : 'Deploy'}</Button>}
        {up && own && (
          <Menu>
            <MenuTrigger asChild><Button icon aria-label="More actions" disabled={!!busy}><DotsThree weight="bold" aria-hidden /></Button></MenuTrigger>
            <MenuContent align="end">
              {runsInVm(app) && <MenuItem icon={<ArrowClockwise size={15} />} onSelect={actions.restart}>Restart</MenuItem>}
              <MenuItem icon={<Stop size={15} />} onSelect={actions.stop}>Stop</MenuItem>
            </MenuContent>
          </Menu>
        )}
      </div>
    </header>
  );
}

/* ── overview ─────────────────────────────────────────────────────────────── */

function Overview({ app, actions, change, domains }: { app: App; actions: AppActions; change: Change<App>; domains: ReturnType<typeof useDomains> }) {
  const { telemetry = false } = useApps();   // then Observability has them
  const all = app.deployments ?? [];
  const live = all.find((d) => d.id === app.currentDeploymentId);
  const last = all[0];
  const running = !!live && app.state !== 'stopped';
  return (
    <div className="ap-stack">
      <Notice app={app} change={change} actions={actions} />
      {live ? (
        <section className="ap-live">
          <h2 className="ap-h">{app.state === 'stopped' ? 'Release' : 'Live release'}</h2>
          <a className="ap-live-title" href={appsHref({ page: 'deployment', id: app.id, deployment: live.id })}>{releaseTitle(live)}</a>
          <div className="ap-meta"><span className="tabular-nums">#{live.seq}</span><CommitMeta d={live} /><Trigger name={live.trigger} /><Ago at={live.createdAt} /></div>
        </section>
      ) : !last && (
        <Blank icon={<Rocket size={28} />} title="Nothing deployed yet" action={sourceLabel(app.source)
          ? <Button variant="accent" loading={actions.busy === 'deploy'} onClick={actions.deploy}><Rocket aria-hidden />Deploy</Button>
          : <LinkButton variant="accent" href={appsHref({ page: 'app', id: app.id, tab: 'settings' })}>Choose a source</LinkButton>}>
          {sourceLabel(app.source) ? app.access_mode === 'none' ? 'The first deployment starts the app.' : 'The first deployment puts the app on its URL.' : 'Pick a repository or an image in Settings first.'}
        </Blank>
      )}
      {(live || last) && <div><Facts app={app} /><LastChange app={app} /></div>}
      {!app.preview_of && <Domains app={app} domains={domains} />}
      {running && runsInVm(app) && !telemetry && <UsageCharts key={app.id} app={app} />}
      {last && (
        <section>
          <div className="ap-hrow"><h2 className="ap-h">Recent deployments</h2>{all.length > 5 && <a className="ap-link" href={appsHref({ page: 'app', id: app.id, tab: 'deployments' })}>View all</a>}</div>
          <DeployRows app={app} rows={all.slice(0, 5)} actions={actions} />
        </section>
      )}
    </div>
  );
}

function Facts({ app }: { app: App }) {
  const s = app.source, vm = runsInVm(app), health = healthOf(app);
  const facts: Array<[string, React.ReactNode]> = [
    ['Source', <span key="s" className="ap-meta-item min-w-0"><SourceMark source={s} size={15} /><span className="truncate" title={sourceLabel(s)}>{sourceLabel(s)}</span></span>],
    ...(vm ? [
      ['Health check', <span key="h" className={`truncate ${health.by === 'program' ? '' : 'font-mono'}`} title={health.ask}>{health.ask}</span>],
      ['Size', sizeText(app)],
      ...(vmsText(app) ? [['VMs', vmsText(app)]] : []),
    ] as Array<[string, React.ReactNode]> : []),
    ['Region', app.region || 'Any'],
    ...(vm && app.sleep_after_minutes !== undefined ? [['Sleep', fmtSleep(app.access_mode === 'none' ? null : app.sleep_after_minutes)] as [string, string]] : []),
  ];
  return <dl className="ap-facts">{facts.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>;
}

/** What the platform last did to the number of VMs, for an app where it sets it. */
function LastChange({ app: { autoscale, autoscale_last: last } }: { app: App }) {
  if (!autoscale || !last) return null;
  const Icon = last.to > last.from ? TrendUp : TrendDown;
  return <p className="ap-foot ap-meta-item"><Icon size={14} aria-hidden /><span>From {last.from} to {last.to} VMs <Ago at={last.at} />: {last.reason}</span></p>;
}

/** The one thing worth knowing first: stopped, unhealthy, a failed deploy, a number of VMs that stays, pushes that no longer deploy, or asleep. */
function Notice({ app, change, actions }: { app: App; change: Change<App>; actions: AppActions }) {
  const { api, ui } = useApps();
  const [busy, setBusy] = useState(false);
  const all = app.deployments ?? [], last = all[0];
  if (app.state === 'stopped') return <Alert title="This app is stopped">{app.access_mode === 'none' ? 'It does not run until you start it.' : 'Its URL does not answer until you start it.'}</Alert>;
  if ((app.state === 'degraded' && !isStarting(app)) || app.health === 'unhealthy') {
    const why = whyUnhealthy(app), health = healthOf(app);
    return <Alert variant="warning" title={health.by === 'program' ? 'The program is not running' : 'The health check is failing'} actions={<LinkButton size="sm" href={appsHref({ page: 'app', id: app.id, tab: 'logs' })}>View logs</LinkButton>}>
      {why.length ? <Why lines={why} /> : health.by === 'program' ? health.fails : <span><code>{health.by === 'cmd' ? health.ask : app.healthPath || '/'}</code>{health.by === 'http' && ` on port ${app.port}`} {health.fails}</span>}</Alert>;
  }
  if (last?.status === 'failed') {
    const e = errorOf(last), step = stepsOf(last).find((s) => s.status === 'failed');
    return <Alert variant="destructive" title={(e?.code && ERROR_TITLE[e.code]) || (step ? `${STEP_LABEL[step.name]} failed` : 'The last deployment failed')}
      actions={<LinkButton size="sm" href={appsHref({ page: 'deployment', id: app.id, deployment: last.id })}>View deployment</LinkButton>}>
      {app.currentDeploymentId ? 'The previous release is still live.' : e?.message || 'Nothing is live yet.'}</Alert>;
  }
  if (app.autoscale && app.autoscale_waits) {
    return <Alert variant="warning" title="The number of VMs stays as it is" media={<Stack size={16} aria-hidden />}>{app.autoscale_waits[0].toUpperCase() + app.autoscale_waits.slice(1)}.</Alert>;
  }
  if (app.source?.kind === 'git' && app.auto_deploy === false && !app.preview_of) {
    const rolled = app.auto_deploy_paused_by === 'rollback' || all.find((d) => d.id === app.currentDeploymentId)?.trigger === 'rollback';
    const on = async () => {
      setBusy(true);
      try { await change(() => api.patch(`/v1/apps/${app.id}`, { auto_deploy: true }, { quiet: true }), withAnswer); ui.toast.success('Auto-deploy is on'); } catch (e: any) { ui.toast.error(e?.message || 'Could not turn on auto-deploy'); }
      setBusy(false);
    };
    return <Alert title={rolled ? 'Rolled back, and auto-deploy is off' : 'Auto-deploy is off'} media={<GitBranch size={16} aria-hidden />}
      actions={<Button size="sm" loading={busy} onClick={on}>Turn on</Button>}>A push does not change what is live.</Alert>;
  }
  if (isAsleep(app)) return <Alert title="This app is asleep" media={<MoonStars size={16} aria-hidden />} actions={<Wake app={app} actions={actions} />}>The next request wakes it.</Alert>;
  return null;
}

/** Up again without a visit: the same as Start. A preview has no actions of its own. */
const Wake = ({ app, actions }: { app: App; actions: AppActions }) => (app.preview_of ? null
  : <Button size="sm" loading={actions.busy === 'start'} disabled={!!actions.busy} onClick={actions.start}><Sun aria-hidden />Wake</Button>);

/** The first line of what a check saw, and the rest when it is opened. A short one is all there is. */
function Why({ lines: [first, ...rest] }: { lines: string[] }) {
  if (!rest.length && first.length <= 60) return <code className="ap-why">{first}</code>;
  return (
    <details className="ap-why">
      <summary><CaretRight size={12} weight="bold" aria-hidden /><code>{first}</code></summary>
      {rest.length > 0 && <pre>{rest.join('\n')}</pre>}
    </details>
  );
}

/* ── deployments ──────────────────────────────────────────────────────────── */

function Deployments({ app, actions }: { app: App; actions: AppActions }) {
  const all = app.deployments ?? [];
  if (!all.length) return <Blank icon={<Rocket size={28} />} title="No deployments yet">Each deploy shows up here with its steps and build log.</Blank>;
  return <><DeployRows app={app} rows={all} actions={actions} />{all.length >= 50 && <p className="ap-foot">The latest {all.length} deployments.</p>}</>;
}

/* ── logs ─────────────────────────────────────────────────────────────────── */

function RuntimeLogs({ app, actions }: { app: App; actions: AppActions }) {
  const { api } = useApps();
  const asleep = isAsleep(app);   // asking a sleeping app for its log is not a reason to wake it
  const up = !!app.currentDeploymentId && app.state !== 'stopped' && !asleep;
  const { data, error, reload } = useLive<string>(`logs:${app.id}:${up}`, async () => (up ? (await api.get(`/v1/apps/${app.id}/logs?lines=2000`, { quiet: true }))?.logs || '' : ''), () => (up ? 3000 : null));
  if (app.state === 'stopped') return <Blank icon={<MoonStars size={28} />} title="The app is stopped" action={<Button variant="accent" loading={actions.busy === 'start'} onClick={actions.start}><Play aria-hidden />Start</Button>}>Start it to see its output.</Blank>;
  if (asleep) return <Blank icon={<MoonStars size={28} />} title="The app is asleep" action={<Wake app={app} actions={actions} />}>Its output shows up here once a request wakes it.</Blank>;
  if (!up) return <Blank icon={<Terminal size={28} />} title="Nothing is running yet">The app’s output shows up here once a deployment is live. Build output is on each deployment.</Blank>;
  if (data === undefined && error) return error.status === 409
    ? <Blank icon={<HeartBreak size={28} />} title="The app is not running right now" action={<Button onClick={reload}>Try again</Button>}>Its output comes back when it is up.</Blank>
    : <LoadError what="the logs" error={error} retry={reload} />;
  return <LogView label="App log" text={data ?? ''} streaming empty={data === undefined ? 'Loading…' : 'No output yet.'} note={error && <span className="ap-log-note">Reconnecting…</span>} />;
}

function PageSkeleton() {
  return (
    <div className="ap-page" role="status" aria-label="Loading">
      <div className="ap-head"><div className="flex flex-col gap-3"><Skeleton width={90} height={14} /><Skeleton width={220} height={26} /><Skeleton width={260} height={14} /></div></div>
      <div className="ap-tabs" />
      <div className="ap-stack"><Skeleton height={72} /><Skeleton height={56} /><Skeleton height={160} /></div>
    </div>
  );
}
