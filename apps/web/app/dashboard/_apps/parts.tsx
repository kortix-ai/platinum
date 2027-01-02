'use client';

// What every Apps page shares: the API and toasts, the address, polling, and the small pieces (status, source mark,
// release line, deployment rows, empty and error states).

import { createContext, useCallback, useContext, useEffect, useRef, useState, type AnchorHTMLAttributes, type ReactNode } from 'react';
import { ArrowSquareOut, CaretRight, CircleNotch, CheckCircle, Circle, ClockCounterClockwise, Cloud, CopySimple, DotsThree, FileArchive, GitBranch, GitCommit, Lightning, LinkSimple, Lock, MinusCircle, Rocket, SlidersHorizontal, User, WarningCircle, XCircle } from '@phosphor-icons/react';
import { Button as BaseButton } from '@/components/base/button';
import { GithubMark } from '@/components/github-mark';
import { Badge } from '@/components/ui/feedback';
import { Button, type ButtonVariant } from '@/components/ui/button';
import { Menu, MenuContent, MenuItem, MenuTrigger } from '@/components/ui/menu';
import {
  afterDeployHref, appState, appsHref, canRollBack, commitUrl, deploymentState, durationOf, errText, extraUrls, fmtDuration, fromFolder, isActive, parseAppsHash, releaseTitle, RELEASE_MAY_HAVE_RUN, SOURCE_NOT_LIVE,
  shortSha, TRIGGER_LABEL, withAnswer, type App, type AppSource, type AppsRoute, type Deployment, type SkippedPush, type StepStatus, type Tone,
} from '@/lib/apps';

/* ── context, address, polling ────────────────────────────────────────────── */

export type Ctx = {
  api: any; ui: { confirm: (o: any) => Promise<any>; toast: any; fmtDate: (d: any) => string; SearchInput: any };
  /** me.features.appsTelemetry: this installation saves the output and the numbers of its apps. */
  telemetry?: boolean;
  /** me.features.appPreviews: pull requests can have a preview here. */
  previews?: boolean;
};
const AppsCtx = createContext<Ctx>(null as unknown as Ctx);
export const AppsProvider = AppsCtx.Provider;
export const useApps = () => useContext(AppsCtx);

export const go = (href: string) => { window.location.hash = href.slice(1); };

/** The Apps page the address names. The dashboard mounts this only in the browser, so reading the hash is safe. */
export function useAppsRoute(): AppsRoute {
  const read = () => (typeof window === 'undefined' ? '' : window.location.hash);
  const [hash, setHash] = useState(read);
  useEffect(() => {
    const on = () => setHash(read());
    on();
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return parseAppsHash(hash);
}

/** Sends a change to what a page shows. `into` puts its answer in what is shown. */
export type Change<T> = <R>(request: () => Promise<R>, into?: (data: T | undefined, answer: R) => T | undefined) => Promise<R>;

/**
 * Loads `load` now and again after `every(data)` ms (null: no more), one request at a time. A hidden tab asks nothing
 * and catches up when it is shown. A failed refresh keeps the last data and reports the error beside it.
 *
 * What changes the data goes through `change`, so that this is the one place that knows which is newer: an answer is
 * what is shown at once, a read that started before it is dropped whatever it says, and the read that follows is
 * believed whatever it says.
 */
export function useLive<T>(key: string, load: () => Promise<T>, every: (data: T | undefined) => number | null) {
  const [state, setState] = useState<{ key: string; data?: T; error?: any }>({ key });
  const fns = useRef({ load, every });
  fns.current = { load, every };
  const live = useRef({ read: () => {}, put: (_: (data: T | undefined) => T | undefined) => {} });
  useEffect(() => {
    let dead = false, timer: ReturnType<typeof setTimeout> | undefined, busy = false, again = false, last: T | undefined, changes = 0;
    const read = async () => {
      if (dead) return;
      if (busy) { again = true; return; }
      clearTimeout(timer);
      busy = true;
      const since = changes, current = () => !dead && since === changes;
      try {
        const data = await fns.current.load();
        if (current()) { last = data; setState({ key, data }); }
      } catch (error) {
        if (current()) setState((s) => ({ key, data: s.key === key ? s.data : undefined, error }));
      }
      busy = false;
      if (dead) return;
      if (again) { again = false; read(); return; }
      const ms = fns.current.every(last);
      if (ms != null) timer = setTimeout(() => { if (!document.hidden) read(); }, ms);
    };
    const put = (into: (data: T | undefined) => T | undefined) => {
      if (dead) return;
      changes++;
      const now = into(last);
      if (now !== undefined) { last = now; setState({ key, data: now }); }
      read();
    };
    const shown = () => { if (!document.hidden) read(); };
    live.current = { read, put };
    read();
    document.addEventListener('visibilitychange', shown);
    return () => { dead = true; clearTimeout(timer); document.removeEventListener('visibilitychange', shown); };
  }, [key]);
  const change: Change<T> = useCallback(async (request, into) => {
    const { read, put } = live.current;
    try {
      const answer = await request();
      put((data) => (into ? into(data, answer) : data));
      return answer;
    } catch (e) { read(); throw e; }   // it may have been carried out all the same
  }, []);
  const mine = state.key === key;
  return { data: mine ? state.data : undefined, error: mine ? state.error : undefined, reload: useCallback(() => live.current.read(), []), change };
}

export type Draft<D> = {
  draft: D | null; saving: boolean; err: string;
  edit: (draft: D | null) => void; refuse: (why: string) => void;
  /** Sends the edits. Answered, they are what is shown (`into`) and no longer edits. Null: refused, and `err` says why. */
  save: <R>(request: () => Promise<R>, into: (data: any, answer: R) => any) => Promise<R | null>;
};
/** A form's unsaved edits and their save on its way. It is kept above the tabs, so another tab and back changes
 *  neither. While it saves, the form is locked (Fields in settings.tsx): the edits sent are the edits there are. */
export function useDraft<D>(change: Change<any>): Draft<D> {
  const [draft, setDraft] = useState<D | null>(null);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');
  return {
    draft, saving, err, refuse: setErr,
    edit: (d) => { setErr(''); setDraft(d); },
    save: async (request, into) => {
      setSaving(true); setErr('');
      try { const answer = await change(request, into); setDraft(null); return answer; } catch (e) { setErr(errText(e)); return null; } finally { setSaving(false); }
    },
  };
}

/** The clock, ticking each second while `on`, for timings that are still running. */
export function useNow(on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [on]);
  return now;
}

/* ── actions ──────────────────────────────────────────────────────────────── */

/** Ends a deployment of app `id`, or says that it is too late for that. */
export async function cancelDeploy({ api, ui }: Pick<Ctx, 'api' | 'ui'>, id: string, d: Deployment) {
  try { return await api.post(`/v1/apps/${id}/deployments/${d.id}/cancel`, {}, { quiet: true }); } catch (e: any) {
    if (e?.body?.code !== 'not_cancellable') throw e;
    ui.toast.info('Too late to cancel: this deployment is already going live.');
  }
}

/** Deploy, roll back, cancel, start, stop, restart. Each says what it will do first when that is not obvious, and a
 *  deploy opens the page that shows it happening. `busy` names the one in flight. */
export function useAppActions(app: Pick<App, 'id' | 'slug' | 'source' | 'auto_deploy' | 'preview_of' | 'access_mode'> | undefined, change: Change<App>) {
  const { api, ui } = useApps();
  const [busy, setBusy] = useState('');
  const base = `/v1/apps/${app?.id}`;
  const run = async (name: string, fn: () => Promise<any>) => {
    setBusy(name);
    try {
      const r = await change(fn, withAnswer);
      if (r?.release_cmd_may_have_run) ui.toast.info(RELEASE_MAY_HAVE_RUN);
      if (r?.source_not_live) ui.toast.info(SOURCE_NOT_LIVE);
      return r;
    } catch (e) { ui.toast.error(errText(e)); } finally { setBusy(''); }
  };
  return {
    busy,
    deploy: () => run('deploy', async () => {
      const of = app?.preview_of;   // it is deployed through the app it is of, and waits in line there
      const r = await api.post(of ? `/v1/apps/${of.app_id}/previews/${of.pull_request}/deploy` : `${base}/deploy`, {}, { quiet: true });
      go(of ? appsHref({ page: 'app', id: of.app_id, tab: 'previews' }) : afterDeployHref(app!.id, r));
      return r;
    }),
    /** Set the app to the port it listens on: that deploys it. */
    usePort: (port: number) => run('port', async () => {
      const r = await api.patch(base, { port }, { quiet: true });
      go(afterDeployHref(app!.id, r));
      return r;
    }),
    rollBack: async (d: Deployment) => {
      const pushes = app?.source?.kind === 'git' && app.auto_deploy !== undefined;
      if (!await ui.confirm({
        title: `Roll back to #${d.seq}?`,
        body: `${app?.slug} goes back to the code and variables of “${releaseTitle(d)}”.${pushes ? '\n\nAuto-deploy turns off, so a push does not undo the rollback. Turn it back on when you are ready.' : ''}`,
        confirmLabel: 'Roll back',
      })) return;
      await run('rollback', async () => { const r = await api.post(`${base}/rollback`, { to_deployment_id: d.id }, { quiet: true }); go(afterDeployHref(app!.id, r)); return r; });
    },
    cancel: (d: Deployment) => run('cancel', () => cancelDeploy({ api, ui }, app!.id, d)),
    start: () => run('start', async () => {
      const r = await api.post(`${base}/start`, {}, { quiet: true });
      if (r?.deployment?.id) go(afterDeployHref(app!.id, r));   // its VM was gone, or it was edited meanwhile: it starts through a deployment
      return r;
    }),
    stop: async () => {
      if (!await ui.confirm({ title: `Stop ${app?.slug}?`, body: app?.access_mode === 'none' ? 'It does not run until you start it again.' : 'The URL stops answering until you start the app again.', confirmLabel: 'Stop' })) return;
      await run('stop', () => api.post(`${base}/stop`, {}, { quiet: true }));
    },
    restart: async () => {
      if (!await ui.confirm({ title: `Restart ${app?.slug}?`, body: 'The app is down for a few seconds and loses what it holds in memory.', confirmLabel: 'Restart' })) return;
      await run('restart', async () => { const r = await api.post(`${base}/restart`, {}, { quiet: true }); ui.toast.success('Restarting'); return r; });
    },
  };
}
export type AppActions = ReturnType<typeof useAppActions>;

/* ── GitHub accounts ──────────────────────────────────────────────────────── */

export type Connection = { id: string; kind: string; name?: string; account_login?: string };

/** The connected GitHub accounts (null until loaded, or while `on` is false), and the way to connect one more. */
export function useConnectGithub(on = true) {
  const { api, ui } = useApps();
  const [conns, setConns] = useState<Connection[] | null>(null);
  const [installable, setInstallable] = useState(false);
  const [error, setError] = useState<any>(null);
  const poll = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  const load = useCallback(async (): Promise<Connection[]> => {
    try {
      const r = await api.get('/v1/apps/connections', { quiet: true });
      setInstallable(!!r?.github_app?.configured); setConns(r?.connections ?? []); setError(null);
      return r?.connections ?? [];
    } catch (e) { setError(e); return []; }
  }, [api]);
  useEffect(() => { if (on) load(); }, [on, load]);
  useEffect(() => () => clearInterval(poll.current), []);
  /** Opens GitHub in a popup; `then` gets the new account, which shows up here when the popup finishes. */
  const connect = async (then?: (c: Connection) => void) => {
    try {
      const r = await api.get('/v1/apps/github/install', { quiet: true });
      if (!r?.url) return;
      window.open(r.url, 'gh-connect', 'width=1020,height=720');
      const had = new Set((conns ?? []).map((c) => c.id)), until = Date.now() + 3 * 60_000;
      clearInterval(poll.current);
      poll.current = setInterval(async () => {
        const fresh = (await load()).find((c) => !had.has(c.id));
        if (fresh) then?.(fresh);
        if (fresh || Date.now() > until) clearInterval(poll.current);
      }, 2000);
    } catch (e) { ui.toast.error(errText(e)); }
  };
  return { conns, installable, error, load, connect };
}

/* ── small pieces ─────────────────────────────────────────────────────────── */

/** A link that looks like a button. */
export function LinkButton({ variant = 'secondary', size = 'md', children, ...rest }: { variant?: ButtonVariant; size?: 'sm' | 'md'; children: ReactNode } & AnchorHTMLAttributes<HTMLAnchorElement>) {
  return <BaseButton variant={variant} size={size} className="ui-btn" data-variant={variant} render={<a {...rest} />}>{children}</BaseButton>;
}
/** A group most people can leave alone: one line, opened when wanted. */
export function More({ label, count, hint, children }: { label: string; count?: number; hint?: string; children: ReactNode }) {
  return (
    <details className="ap-more">
      <summary><CaretRight size={12} weight="bold" aria-hidden />{label}{(!!count || hint) && <span className="ap-more-hint">{count || hint}</span>}</summary>
      <div className="ap-more-body">{children}</div>
    </details>
  );
}
export const NewTab = () => <span className="sr-only"> (opens in a new tab)</span>;
/** Copies a value, and names what it copied. */
export function Copy({ value, what }: { value: string; what: string }) {
  const { ui } = useApps();
  // A page not served over HTTPS has no clipboard at all, and a browser may refuse it: either is said.
  const copy = async () => {
    try { await navigator.clipboard.writeText(value); ui.toast.success(`${what} copied`); } catch { ui.toast.error(`Could not copy the ${what.toLowerCase()}. Select it and copy it yourself.`); }
  };
  return <Button variant="ghost" size="sm" icon aria-label={`Copy ${what.toLowerCase()}`} onClick={copy}><CopySimple aria-hidden /></Button>;
}
/** The app's address, and that of its extra port: links while it answers, plain text when nothing is behind them. A lock says it is not public. `brief`: of the second only its name. */
export function AppUrl({ app, className, brief = false }: { app: App; className: string; brief?: boolean }) {
  if (app.access_mode === 'none') return <span className={className}>No address</span>;
  if (!app.url) return null;
  const lock = app.access_mode && app.access_mode !== 'public' && <><Lock size={14} aria-hidden /><span className="sr-only">Needs a {app.access_mode}: </span></>;
  const answers = !!app.currentDeploymentId && app.state !== 'stopped';
  const at = (url: string, name?: string) => {
    const text = <>{lock}<span className="truncate">{name ?? hostOf(url)}</span></>;
    if (!answers) return <span key={url} className={className}>{text}</span>;
    return <a key={url} className={className} href={url} title={name && hostOf(url)} target="_blank" rel="noopener noreferrer">{text}<ArrowSquareOut size={14} aria-hidden /><NewTab /></a>;
  };
  const extra = extraUrls(app);
  if (!extra.length) return at(app.url);
  return <span className="ap-urls" data-brief={brief || undefined}>{at(app.url)}{extra.map(([name, url]) => at(url, brief ? name : undefined))}</span>;
}
export const hostOf = (url?: string) => (url || '').replace(/^https?:\/\//, '').replace(/\/$/, '');

export const StateBadge = ({ app }: { app: Pick<App, 'state' | 'health'> }) => { const s = appState(app); return <Badge tone={s.tone}>{s.label}</Badge>; };
export const DeployBadge = ({ d, app }: { d: Deployment; app: App }) => { const s = deploymentState(d, app.state !== 'stopped'); return <Badge tone={s.tone}>{s.label}</Badge>; };

export const TONE_CLASS: Record<Tone, string> = { ok: 'ap-ok', warn: 'ap-warn', danger: 'ap-danger', info: 'ap-info', neutral: 'ap-muted' };
export function StepIcon({ status, size = 18 }: { status: StepStatus; size?: number }) {
  const p = { size, 'aria-hidden': true } as const;
  if (status === 'done') return <CheckCircle {...p} weight="fill" className={TONE_CLASS.ok} />;
  if (status === 'failed') return <XCircle {...p} weight="fill" className={TONE_CLASS.danger} />;
  if (status === 'running') return <CircleNotch {...p} weight="bold" className={`${TONE_CLASS.info} ap-turn`} />;
  if (status === 'skipped') return <MinusCircle {...p} className={TONE_CLASS.neutral} />;
  return <Circle {...p} className={TONE_CLASS.neutral} />;
}
/** A deployment's status as one icon, for dense rows; the word sits beside it for everyone. */
export function StatusIcon({ d, serving, size = 18 }: { d: Deployment; serving: boolean; size?: number }) {
  if (isActive(d.status)) return <StepIcon status={d.status === 'queued' ? 'pending' : 'running'} size={size} />;
  if (d.status === 'live' && serving) return <StepIcon status="done" size={size} />;
  if (d.status === 'failed') return <StepIcon status="failed" size={size} />;
  if (d.status === 'cancelled' || deploymentState(d).label === 'Skipped') return <StepIcon status="skipped" size={size} />;
  return <CheckCircle size={size} aria-hidden className={TONE_CLASS.neutral} />;
}

function DockerMark({ size = 16 }: { size?: number }) {
  const mask = 'url(https://cdn.simpleicons.org/docker) center / contain no-repeat';
  return <span aria-hidden className="inline-block shrink-0 bg-current" style={{ width: size, height: size, mask, WebkitMask: mask }} />;
}
export function SourceMark({ source, size = 16 }: { source?: AppSource | null; size?: number }) {
  if (source?.kind === 'git') return /github\.com/i.test(source.repo) ? <GithubMark size={size} /> : <GitBranch size={size} aria-hidden />;
  return fromFolder(source) ? <FileArchive size={size} aria-hidden /> : <DockerMark size={size} />;
}
const TRIGGER_ICON: Record<string, typeof User> = { create: Rocket, manual: User, push: GitCommit, env: SlidersHorizontal, rollback: ClockCounterClockwise, hook: LinkSimple };
export function Trigger({ name }: { name?: string | null }) {
  if (!name) return null;
  const Icon = TRIGGER_ICON[name] ?? Lightning;
  return <span className="ap-meta-item"><Icon size={14} aria-hidden />{TRIGGER_LABEL[name] ?? name}</span>;
}

/** Branch, commit and author of a release. An image release has none of these and shows its image instead. */
export function CommitMeta({ d, link = true }: { d: Deployment; link?: boolean }) {
  const c = d.commit, href = commitUrl(d.source, c?.sha);
  const branch = c?.branch || (d.source?.kind === 'git' ? d.source.ref : null);
  if (!c && d.source?.kind !== 'git') return null;
  return (
    <>
      {branch && <span className="ap-meta-item min-w-0"><GitBranch size={14} aria-hidden /><span className="truncate">{branch}</span></span>}
      {c?.sha && (link && href
        ? <a href={href} target="_blank" rel="noopener noreferrer" className="ap-link font-mono">{shortSha(c.sha)}<NewTab /></a>
        : <span className="font-mono">{shortSha(c.sha)}</span>)}
      {c?.author && <span className="ap-meta-item ap-author"><User size={14} aria-hidden /><span className="truncate">{c.author}</span></span>}
    </>
  );
}

export function Ago({ at }: { at?: string | null }) {
  const { ui } = useApps();
  if (!at) return null;
  return <time dateTime={at} title={new Date(at).toLocaleString()} suppressHydrationWarning>{ui.fmtDate(at)}</time>;
}

/* ── deployment rows ──────────────────────────────────────────────────────── */

export function DeployRows({ app, rows, actions }: { app: App; rows: Deployment[]; actions: AppActions }) {
  const now = useNow(rows.some((d) => isActive(d.status)));
  const serving = app.state !== 'stopped';
  return (
    <ul className="ap-rows">
      {app.skipped_push && <LeftOut push={app.skipped_push} source={app.source} />}
      {rows.map((d) => (
        <li key={d.id} className="ap-row ap-row-dpl">
          <StatusIcon d={d} serving={serving} />
          <span className="ap-row-main">
            <a className="ap-row-link" href={appsHref({ page: 'deployment', id: app.id, deployment: d.id })}>{releaseTitle(d)}</a>
            <span className="ap-meta"><span className="tabular-nums">#{d.seq}</span><CommitMeta d={d} link={false} /></span>
          </span>
          <span className="ap-row-state">{deploymentState(d, serving).label}</span>
          <span className="ap-row-trigger ap-meta"><Trigger name={d.trigger} /></span>
          <span className="ap-row-time tabular-nums">{fmtDuration(durationOf(d, now))}</span>
          <span className="ap-row-age"><Ago at={d.createdAt} /></span>
          <span className="ap-row-act">
            {canRollBack(d) && !app.preview_of && (
              <Menu>
                <MenuTrigger asChild><Button variant="ghost" size="sm" icon aria-label={`Actions for deployment #${d.seq}`}><DotsThree weight="bold" aria-hidden /></Button></MenuTrigger>
                <MenuContent align="end"><MenuItem icon={<ClockCounterClockwise size={15} />} disabled={!!actions.busy} onSelect={() => actions.rollBack(d)}>Roll back to this</MenuItem></MenuContent>
              </Menu>
            )}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** The last push, when it touched none of the app's watch paths: why nothing was deployed. */
function LeftOut({ push, source }: { push: SkippedPush; source?: AppSource | null }) {
  const href = commitUrl(source, push.sha), title = push.message || shortSha(push.sha);
  return (
    <li className="ap-row ap-row-dpl">
      <StepIcon status="skipped" />
      <span className="ap-row-main">
        {href ? <a className="ap-row-link" href={href} target="_blank" rel="noopener noreferrer">{title}<NewTab /></a> : <span className="ap-row-link">{title}</span>}
        <span className="ap-meta"><span>No watched file changed</span><span className="ap-author font-mono">{shortSha(push.sha)}</span></span>
      </span>
      <span className="ap-row-state">Skipped</span>
      <span className="ap-row-trigger ap-meta"><Trigger name="push" /></span>
      <span className="ap-row-time" />
      <span className="ap-row-age"><Ago at={push.at} /></span>
      <span className="ap-row-act" />
    </li>
  );
}

/* ── page states ──────────────────────────────────────────────────────────── */

export function Blank({ icon, title, children, action }: { icon?: ReactNode; title: ReactNode; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="ap-blank">
      {icon && <span className="ap-blank-icon" aria-hidden>{icon}</span>}
      <p className="ap-blank-title">{title}</p>
      {children && <p className="ap-blank-text">{children}</p>}
      {action && <div className="ap-blank-act">{action}</div>}
    </div>
  );
}
export function LoadError({ what, error, retry }: { what: string; error: any; retry: () => void }) {
  return <Blank icon={<Cloud size={28} />} title={`Could not load ${what}`} action={<Button onClick={retry}>Try again</Button>}>{errText(error)}</Blank>;
}
/** Shown over data that a refresh failed to update, so a stale page never passes for a live one. */
export function StaleNote({ error, retry }: { error: any; retry: () => void }) {
  return (
    <p role="status" className="ap-stale">
      <WarningCircle size={14} aria-hidden />Not updating: {errText(error)}
      <button type="button" className="ap-link hit-area-y-3" onClick={retry}>Try again</button>
    </p>
  );
}
