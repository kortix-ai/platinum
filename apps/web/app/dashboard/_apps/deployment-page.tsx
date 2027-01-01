'use client';

// One deployment, happening or finished: what it is, its four steps with their timings, the build log as it is written,
// and what went wrong with what to do about it.

import { useEffect, useState } from 'react';
import { ArrowSquareOut, ClockCounterClockwise, Rocket, X } from '@phosphor-icons/react';
import { Button, Segmented } from '@/components/ui/button';
import { Alert, Skeleton } from '@/components/ui/feedback';
import {
  appsHref, canCancel, canRollBack, deploymentState, durationOf, elapsed, errorOf, ERROR_TITLE, extraUrls, fmtDuration, isActive, releaseTitle, STEP_LABEL, stepsOf, type App, type Deployment, type Step,
} from '@/lib/apps';
import { Ago, Blank, CommitMeta, DeployBadge, hostOf, LinkButton, LoadError, NewTab, StaleNote, StepIcon, Trigger, useApps, useAppActions, useLive, useNow } from './parts';
import { appCrumbs, Crumbs } from './app-page';
import { LogView } from './log-view';
import { ReleaseOutput } from './observe-page';

export function DeploymentPage({ app, id, actions }: { app: App; id: string; actions: ReturnType<typeof useAppActions> }) {
  const { api, telemetry = false } = useApps();
  const [shown, setShown] = useState('build');
  const url = `/v1/apps/${app.id}/deployments/${encodeURIComponent(id)}`;
  const { data, error, reload, change } = useLive<Deployment>(id, () => api.get(url, { quiet: true }), (d) => (!d || isActive(d.status) ? 1500 : 15_000));
  const listed = app.deployments?.find((d) => d.id === id);
  const d = data ?? listed;
  const active = isActive(d?.status);
  const now = useNow(active);
  const log = useBuildLog(url, data);
  const all = appsHref({ page: 'app', id: app.id, tab: 'deployments' });

  if (!d) {
    if (!error) return <div className="ap-page" role="status" aria-label="Loading"><div className="ap-head"><div className="flex flex-col gap-3"><Skeleton width={160} height={14} /><Skeleton width={300} height={26} /><Skeleton width={240} height={14} /></div></div><div className="ap-stack"><Skeleton height={70} /><Skeleton height={320} /></div></div>;
    return error.status === 404
      ? <Blank icon={<Rocket size={28} />} title="This deployment does not exist" action={<LinkButton href={all}>All deployments</LinkButton>} />
      : <LoadError what="this deployment" error={error} retry={reload} />;
  }
  const e = errorOf(d), took = fmtDuration(durationOf(d, now));
  const ahead = d.status === 'queued' ? app.deployments?.find((x) => x.seq < d.seq && isActive(x.status)) : undefined;
  const isLive = d.id === app.currentDeploymentId;
  // It printed something once it had a VM. Where that is kept, it can be read here, after the VM is gone too.
  const ran = telemetry && d.source?.kind !== 'static' && stepsOf(d).some((s) => s.name === 'boot' && (s.status === 'running' || s.status === 'done' || s.status === 'failed'));
  const which = ran && <Segmented name="deployment-log" label="Log" value={shown} onChange={setShown} options={[{ value: 'build', label: 'Build log' }, { value: 'runtime', label: 'Runtime log' }]} />;
  const newest = !app.deployments?.length || app.deployments[0].id === d.id;
  // Offered once: not on an older deployment, nor when the port was changed since, nor on a preview, whose port is its app's.
  const fix = newest && !app.preview_of && e?.listens_on !== app.port ? e?.listens_on : undefined;
  return (
    <div className="ap-page">
      {error && <StaleNote error={error} retry={reload} />}
      <header className="ap-head">
        <div className="min-w-0">
          <Crumbs items={[...appCrumbs(app), { label: 'Deployments', href: all }, { label: `#${d.seq}` }]} />
          <div className="ap-title"><h1 title={releaseTitle(d)}>{releaseTitle(d)}</h1><span role="status"><DeployBadge d={d} app={app} /></span></div>
          <div className="ap-meta ap-meta-head"><CommitMeta d={d} /><Trigger name={d.trigger} /><Ago at={d.createdAt} />{took && <span className="ap-took tabular-nums">{took}</span>}</div>
        </div>
        <div className="ap-actions">
          {canCancel(d) && <Button loading={actions.busy === 'cancel'} disabled={!!actions.busy} onClick={() => change(() => actions.cancel(d))}><X aria-hidden />Cancel</Button>}
          {canRollBack(d) && !app.preview_of && <Button loading={actions.busy === 'rollback'} disabled={!!actions.busy} onClick={() => actions.rollBack(d)}><ClockCounterClockwise aria-hidden />Roll back to this</Button>}
          {!active && newest && <Button variant={d.status === 'failed' || d.status === 'cancelled' ? 'accent' : 'secondary'} loading={actions.busy === 'deploy'} disabled={!!actions.busy} onClick={actions.deploy}><Rocket aria-hidden />Redeploy</Button>}
          {isLive && app.url && app.state !== 'stopped' && <LinkButton href={app.url} target="_blank" rel="noopener noreferrer"><ArrowSquareOut aria-hidden />Visit<span className="sr-only"> {hostOf(app.url)}</span><NewTab /></LinkButton>}
          {isLive && app.state !== 'stopped' && extraUrls(app).map(([name, url]) => <LinkButton key={name} href={url} title={hostOf(url)} target="_blank" rel="noopener noreferrer"><ArrowSquareOut aria-hidden />Visit {name}<NewTab /></LinkButton>)}
        </div>
      </header>
      <div className="ap-stack">
        {e && d.status === 'failed' && (
          <Alert variant="destructive" title={(e.code && ERROR_TITLE[e.code]) || 'This deployment failed'}
            actions={fix ? <Button size="sm" loading={actions.busy === 'port'} disabled={!!actions.busy} onClick={() => actions.usePort(fix)}>Use port {fix}</Button>
              : (e.code === 'health_failed' || e.code === 'release_failed') && <LinkButton size="sm" href={appsHref({ page: 'app', id: app.preview_of?.app_id ?? app.id, tab: 'settings' })}>Settings</LinkButton>}>
            <span className="block whitespace-pre-wrap break-words">{sentence(e.message)}</span>{e.hint && <span className="mt-1 block font-medium">{e.hint}</span>}
          </Alert>
        )}
        {e && d.status === 'cancelled' && <p className="ap-sub">{sentence(e.message)}.</p>}
        {ahead && <Alert title={`Waiting for #${ahead.seq} to finish`} actions={<LinkButton size="sm" href={appsHref({ page: 'deployment', id: app.id, deployment: ahead.id })}>View #{ahead.seq}</LinkButton>}>An app deploys one release at a time. A newer deploy takes this one’s place.</Alert>}
        {e && d.status === 'queued' && !ahead && <Alert title="Waiting to start">{sentence(e.message)}.</Alert>}
        <ol className="ap-steps" aria-label="Steps">{stepsOf(d, !!app.release_cmd).map((s) => <StepCell key={s.name} s={s} now={now} />)}</ol>
        {ran && shown === 'runtime' ? <ReleaseOutput key={d.id} app={app} d={d} title={which} /> : <section>
          {which && <div className="ap-hrow">{which}</div>}
          <LogView label="Build log" text={log.text} streaming={active}
            empty={log.error ? 'The log could not be loaded. Trying again…' : d.status === 'queued' ? 'The log starts when the build does.' : active || !log.done ? 'Waiting for output…' : deploymentState(d).label === 'Skipped' ? 'A newer deploy took this one’s place before it started.' : 'This deployment wrote no log.'}
            note={log.error && log.text ? <span className="ap-log-note">Reconnecting…</span> : undefined} />
        </section>}
      </div>
    </div>
  );
}

const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const STEP_WORD = { pending: 'Waiting', running: 'Running', done: 'Done', failed: 'Failed', skipped: 'Skipped' } as const;
function StepCell({ s, now }: { s: Step; now: number }) {
  const t = s.status === 'running' ? elapsed(s.started_at, null, now) : s.finished_at ? elapsed(s.started_at, s.finished_at, now) : null;
  return (
    <li className="ap-step" data-status={s.status}>
      <StepIcon status={s.status} />
      <span className="ap-step-name">{STEP_LABEL[s.name]}</span>
      {/* A finished step shows its time; the word is said only where there is none, and to a screen reader always. One
          that a cancel cut short had begun, so it was not skipped. */}
      <span className="ap-step-time tabular-nums">{t != null && s.status !== 'skipped' ? <>{fmtDuration(t)}<span className="sr-only"> {STEP_WORD[s.status]}</span></> : s.status === 'skipped' && s.started_at ? 'Stopped' : STEP_WORD[s.status]}</span>
    </li>
  );
}

/** The build log, a piece at a time from the last cursor until the API says it is done. An older API has no such route
 *  (404): the deployment itself carries the whole log there. */
function useBuildLog(url: string, d: Deployment | undefined) {
  const { api } = useApps();
  const [s, setS] = useState({ text: '', done: false, error: false });
  const [legacy, setLegacy] = useState(false);
  useEffect(() => {
    let dead = false, cursor = 0, text = '', fails = 0, timer: ReturnType<typeof setTimeout> | undefined;
    const pull = async () => {
      if (dead) return;
      if (document.hidden) { timer = setTimeout(pull, 1500); return; }
      let wait = 1200;
      try {
        const r = await api.get(`${url}/logs?cursor=${cursor}`, { quiet: true });
        if (dead) return;
        fails = 0;
        text += r?.text ?? '';
        const moved = r?.cursor != null && r.cursor !== cursor;
        if (r?.cursor != null) cursor = r.cursor;
        setS({ text, done: !!r?.done, error: false });
        // Done, or an answer we can not page through: stop. A long log that comes in pages is read without waiting.
        if (r?.done && !(moved && r.text)) return;
        if (moved && r?.text) wait = r.done ? 0 : 600;
      } catch (e: any) {
        if (dead) return;
        if (e?.status === 404) { setLegacy(true); return; }
        setS((v) => ({ ...v, error: true }));
        wait = Math.min(15_000, 1500 * 2 ** fails++);
      }
      timer = setTimeout(pull, wait);
    };
    pull();
    return () => { dead = true; clearTimeout(timer); };
  }, [url]);
  return legacy ? { text: d?.build_logs ?? '', done: !!d && !isActive(d.status), error: false } : s;
}
