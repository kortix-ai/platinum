'use client';

// The previews of an app's pull requests: what became of each, and beside them what one costs. The setup, at
// #apps/<id>/previews/setup, takes the list's place while previews are off (previews-setup.tsx). The rules are in
// lib/appPreviews.ts.

import { useState, type CSSProperties, type ReactNode } from 'react';
import { ArrowSquareOut, DotsThree, Gear, GitPullRequest, HourglassMedium, ListChecks, MoonStars, PauseCircle, Rocket, Trash, WarningCircle, X } from '@phosphor-icons/react';
import { GithubMark } from '@/components/github-mark';
import { Button } from '@/components/ui/button';
import { Alert, Skeleton } from '@/components/ui/feedback';
import { Menu, MenuContent, MenuItem, MenuTrigger } from '@/components/ui/menu';
import {
  PREVIEW_GROUPS, previewsBlocked, previewsMove, previewState, previewUrls, pullAbout, pullCost, pullNumber, pullTitle, repoOf, withPull,
  type Blocked, type Previews, type PreviewsDraft, type PreviewState, type PullRequest,
} from '@/lib/appPreviews';
import { appsHref, canCancel, errText, isActive, shortSha, type App } from '@/lib/apps';
import { Ago, Blank, cancelDeploy, go, LinkButton, LoadError, NewTab, StaleNote, StepIcon, TONE_CLASS, useApps, useDraft, useLive, type Change } from './parts';
import { PreviewsSetup } from './previews-setup';
import './previews.css';

/** An app's previews, read while their tab is `open`, and the edits to their setup, which outlast a look at another tab. */
export function usePreviews(id: string, open: boolean) {
  const { api } = useApps();
  const live = useLive<Previews | undefined>(`previews:${id}:${open}`, async () => (open ? api.get(`/v1/apps/${encodeURIComponent(id)}/previews`, { quiet: true }) : undefined),
    (d) => (!open ? null : d && previewsMove(d) ? 2500 : 10_000));
  return { ...live, form: useDraft<PreviewsDraft>(live.change) };
}

const newTab = (url: string) => () => { window.open(url, '_blank', 'noopener,noreferrer'); };

/** `domains`: how many of its own the app has. */
export function PreviewsPage({ app, previews: { data, error, reload, change, form }, setup, domains }: { app: App; previews: ReturnType<typeof usePreviews>; setup: boolean; domains: number }) {
  if (!data) {
    if (!error) return <div className="ap-stack" role="status" aria-label="Loading"><Skeleton height={60} /><Skeleton height={240} /></div>;
    return error.body?.code === 'region_unsupported' ? <Blank icon={<GitPullRequest size={28} />} title="Previews are not available in this region yet" /> : <LoadError what="the previews" error={error} retry={reload} />;
  }
  const blocked = previewsBlocked(app, data);
  return (
    <>
      {error && <StaleNote error={error} retry={reload} />}
      {data.enabled && !setup ? <List app={app} d={data} blocked={blocked} change={change} /> : <PreviewsSetup app={app} d={data} blocked={blocked} form={form} domains={domains} />}
    </>
  );
}

export function BlockedNote({ of: { title, text, link }, children }: { of: Blocked; children?: ReactNode }) {
  const away = !!link && !link.href.startsWith('#');
  return (
    <Alert className="ap-pr-note" variant="warning" title={title} actions={<>
      {link && <LinkButton size="sm" href={link.href} {...(away ? { target: '_blank', rel: 'noopener noreferrer' } : {})}>{link.github ? <GithubMark size={14} /> : <Gear aria-hidden />}{link.label}{away && <NewTab />}</LinkButton>}
      {children}
    </>}>{text}</Alert>
  );
}

/* ── the list ─────────────────────────────────────────────────────────────── */

type ChangeAll = Change<Previews | undefined>;

function List({ app, d, blocked, change }: { app: App; d: Previews; blocked: Blocked | null; change: ChangeAll }) {
  const { api, ui } = useApps();
  const all = d.pull_requests;
  const deploy = async (n: number) => {
    await change(() => api.post(`/v1/apps/${app.id}/previews/${n}/deploy`, {}, { quiet: true }), withPull);
    ui.toast.success(`#${n} is in line`);
  };
  const ask = () => ui.confirm({
    title: 'Deploy a pull request', confirmLabel: 'Deploy',
    input: { label: `Number of an open pull request in ${repoOf(app)}`, placeholder: '231', validate: (v: string) => (pullNumber(v) ? null : 'Enter its number, like 231.') },
    action: (v: string) => deploy(pullNumber(v)!),
  });
  return (
    <div className="ap-prs" style={{ '--ap-pr-n': `${1 + Math.max(1, ...all.map((p) => String(p.number).length))}ch` } as CSSProperties}>
      {blocked && <BlockedNote of={blocked} />}
      <aside className="ap-prs-side" aria-label="Cost of a preview">
        <Button disabled={!!blocked} onClick={ask}><Rocket aria-hidden />Deploy a pull request</Button>
        <p className="ap-prs-cost"><span>Estimate per pull request</span><strong className="tabular-nums">{pullCost(d.estimate)}</strong><a className="ap-link" href={appsHref({ page: 'app', id: app.id, tab: 'previews', setup: true })}>Prices and setup</a></p>
      </aside>
      <div className="ap-stack ap-prs-list">
        {PREVIEW_GROUPS.map((group) => {
          const rows = all.filter((p) => previewState(p).group === group);
          return rows.length > 0 && (
            <section key={group}>
              <div className="ap-hrow"><h2 className="ap-h">{group} <span className="ap-muted tabular-nums">{rows.length}</span></h2></div>
              <ul className="ap-rows">{rows.map((p) => <Row key={p.number} of={app} p={p} off={!!blocked} deploy={deploy} change={change} />)}</ul>
              {group === 'Waiting' && rows.some((p) => p.waits?.until) && <p className="ap-foot">One that gets no room within a day leaves the line until its next push.</p>}
            </section>
          );
        })}
        {!all.length && <Blank icon={<GitPullRequest size={28} />} title="No previews yet">{!blocked && 'An open pull request gets one with its next push.'}</Blank>}
        {d.total > all.length && <p className="ap-foot">The first {all.length} of {d.total}.</p>}
      </div>
    </div>
  );
}

function StateIcon({ of }: { of: PreviewState['icon'] }) {
  const p = { size: 18, 'aria-hidden': true } as const;
  if (of === 'asleep') return <MoonStars {...p} className={TONE_CLASS.neutral} />;
  if (of === 'waiting') return <HourglassMedium {...p} className={TONE_CLASS.neutral} />;
  if (of === 'held') return <PauseCircle {...p} className={TONE_CLASS.neutral} />;
  return of === 'unhealthy' ? <WarningCircle {...p} weight="fill" className={TONE_CLASS.warn} /> : <StepIcon status={of} />;
}

/** `off`: nothing is deployed now. */
function Row({ of, p, off, deploy, change }: { of: App; p: PullRequest; off: boolean; deploy: (n: number) => Promise<void>; change: ChangeAll }) {
  const { api, ui } = useApps();
  const [busy, setBusy] = useState(false);
  const { number: n, preview } = p, s = previewState(p), d = preview?.deployment;
  const run = async (what: () => Promise<unknown>) => { setBusy(true); try { await what(); } catch (e) { ui.toast.error(errText(e)); } setBusy(false); };
  // One that is on its way needs no second deploy. While it is, or after it failed, its address may serve an older commit.
  const idle = !p.waits && !isActive(d?.status), serves = !!preview?.live_sha, button = s.group === 'Up' && serves ? 'open' : idle ? 'deploy' : null;
  const release = preview && d ? appsHref({ page: 'deployment', id: preview.id, deployment: d.id }) : undefined;
  const again = () => run(() => deploy(n));
  const remove = () => ui.confirm({
    title: `Delete the preview of #${n}?`, body: 'Its address stops working. A new commit or a deploy by hand brings it back.', confirmLabel: 'Delete', danger: true,
    action: () => change(() => api.del(`/v1/apps/${preview!.id}`, { quiet: true }), (all) => withPull(all, { ...p, preview: null, waits: null, held: true })),
  });
  return (
    <li className="ap-row ap-pr">
      <StateIcon of={s.icon} />
      <span className="ap-pr-main">
        <a className="ap-pr-title" href={p.url} target="_blank" rel="noopener noreferrer" title={pullAbout(p) || undefined}>{pullTitle(p)}<NewTab /></a>
        {s.why && (s.group === 'Failed' ? <a className="ap-link ap-danger" href={release}>{s.why.text}</a> : <span className={TONE_CLASS[s.why.tone]}>{s.why.text}</span>)}
      </span>
      <span className="ap-pr-meta"><span className="ap-pr-n tabular-nums">#{n}</span><span className="ap-row-state">{s.label}</span><span className="ap-row-age"><Ago at={p.updated_at} /></span></span>
      <span className="ap-pr-act">
        {button === 'open' && <LinkButton size="sm" href={preview!.url} target="_blank" rel="noopener noreferrer"><ArrowSquareOut aria-hidden /><span>Open<span className="sr-only"> the preview of #{n}</span></span><NewTab /></LinkButton>}
        {button === 'deploy' && <Button size="sm" loading={busy} disabled={off} onClick={again}><Rocket aria-hidden /><span>Deploy<span className="sr-only"> #{n}</span></span></Button>}
        <Menu>
          <MenuTrigger asChild><Button variant="ghost" size="sm" icon aria-label={`More for #${n}`}><DotsThree weight="bold" aria-hidden /></Button></MenuTrigger>
          <MenuContent align="end">
            {release && <MenuItem icon={<ListChecks size={15} />} onSelect={() => go(release)}>View deployment</MenuItem>}
            {serves && button !== 'open' && <MenuItem icon={<ArrowSquareOut size={15} />} onSelect={newTab(preview!.url)}>Open {shortSha(preview!.live_sha)}</MenuItem>}
            {serves && previewUrls(of, preview!).map(([name, url]) => <MenuItem key={name} icon={<ArrowSquareOut size={15} />} onSelect={newTab(url)}>Open {name}</MenuItem>)}
            {idle && button !== 'deploy' && <MenuItem icon={<Rocket size={15} />} disabled={off || busy} onSelect={again}>Deploy again</MenuItem>}
            {d && canCancel(d) && <MenuItem icon={<X size={15} />} disabled={busy} onSelect={() => run(() => change(() => cancelDeploy({ api, ui }, preview!.id, d)))}>Cancel deployment</MenuItem>}
            <MenuItem icon={<GithubMark size={15} />} onSelect={newTab(p.url)}>Open on GitHub</MenuItem>
            {preview && <MenuItem icon={<Trash size={15} />} danger onSelect={remove}>Delete preview</MenuItem>}
          </MenuContent>
        </Menu>
      </span>
    </li>
  );
}
