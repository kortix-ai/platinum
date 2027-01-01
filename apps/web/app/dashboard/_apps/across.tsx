'use client';

// What is about every app rather than one of them: the pages under Apps in the sidebar. What belongs to one app
// (its logs, variables, settings) stays in that app's tabs.

import { useEffect, useState } from 'react';
import { GitCommit, Trash } from '@phosphor-icons/react';
import { GithubMark } from '@/components/github-mark';
import { Button } from '@/components/ui/button';
import { appsHref, deploymentState, durationOf, errText, fmtDuration, isActive, releaseTitle, type AppDeployment, type AppsRoute } from '@/lib/apps';
import { Ago, Blank, CommitMeta, go, LoadError, StaleNote, StatusIcon, Trigger, useApps, useAppsRoute, useConnectGithub, useLive, useNow } from './parts';
import { Crumbs } from './app-page';
import { RowsSkeleton } from './AppsTab';

const PAGES: Array<[Extract<AppsRoute, { page: 'list' | 'deployments' }>, string]> = [
  [{ page: 'list' }, 'All apps'], [{ page: 'deployments' }, 'Deployments'],
];

/** The rows under Apps in the sidebar (shell.tsx). The address is the state, so they cannot disagree with the page. */
export function AppsSubnav({ active }: { active: boolean }) {
  const { page } = useAppsRoute();
  const here = page === 'deployments' ? page : 'list';
  return (
    <ul className="dx-rail-sub" aria-label="Apps">
      {PAGES.map(([r, label]) => (
        <li key={r.page}>
          <button type="button" className="dx-rail-subitem" aria-current={active && here === r.page ? 'page' : undefined} onClick={() => go(appsHref(r))}>
            <span className="dx-rail-label">{label}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

export function AllDeployments() {
  const { api } = useApps();
  // How many are asked for. All of them are read each time, so that nothing is missing between two when a new release comes on top.
  const [pages, setPages] = useState(1);
  const { data: shown, error, reload } = useLive<{ rows: AppDeployment[]; pages: number; more: boolean }>('all-deployments', async () => {
    const rows: AppDeployment[] = [];
    for (let n = 1, cursor = ''; ; n++) {
      const r = await api.get(`/v1/apps/deployments?limit=100${cursor && `&cursor=${encodeURIComponent(cursor)}`}`, { quiet: true });
      // An API from before the list had pages answers with the newest 100.
      if (Array.isArray(r)) return { rows: r, pages: n, more: false };
      rows.push(...(r?.deployments ?? []));
      if (!r?.next_cursor || n >= pages) return { rows, pages: n, more: !!r?.next_cursor };
      cursor = r.next_cursor;
    }
  }, (s) => s?.rows.some((d) => isActive(d.status)) ? 4000 : 20_000);
  const data = shown?.rows, now = useNow(!!data?.some((d) => isActive(d.status)));
  useEffect(() => { if (pages > 1) reload(); }, [pages]);
  if (!data) return error ? <LoadError what="the deployments" error={error} retry={reload} /> : <RowsSkeleton />;
  return (
    <>
      {error && <StaleNote error={error} retry={reload} />}
      {!data.length ? <Blank icon={<GitCommit size={28} />} title="No deployments yet" /> : (
        <ul className="ap-rows" aria-label="Deployments">
          {data.map((d) => {
            const serving = d.app.state !== 'stopped';
            return (
              <li key={d.id} className="ap-row ap-row-dpl">
                <StatusIcon d={d} serving={serving} />
                <span className="ap-row-main">
                  <a className="ap-row-link" href={appsHref({ page: 'deployment', id: d.app.id, deployment: d.id })}>{d.app.name || d.app.slug}</a>
                  <span className="ap-meta"><span className="tabular-nums">#{d.seq}</span><span className="truncate">{releaseTitle(d)}</span><CommitMeta d={d} link={false} /></span>
                </span>
                <span className="ap-row-state">{deploymentState(d, serving).label}</span>
                <span className="ap-row-trigger ap-meta"><Trigger name={d.trigger} /></span>
                <span className="ap-row-time tabular-nums">{fmtDuration(durationOf(d, now))}</span>
                <span className="ap-row-age"><Ago at={d.createdAt} /></span>
                <span className="ap-row-act" />
              </li>
            );
          })}
        </ul>
      )}
      {shown?.more && <Button size="sm" className="mt-3" loading={pages > shown.pages && !error} onClick={() => (pages > shown.pages ? reload() : setPages(pages + 1))}>Show more</Button>}
    </>
  );
}

/** Opened from the source fields (source-fields.tsx): set up once, so it has no row in the sidebar. */
export function GithubAccounts() {
  const { api, ui } = useApps();
  const { conns, installable, error, load, connect } = useConnectGithub();
  const [busy, setBusy] = useState('');
  const remove = async (id: string, name: string) => {
    if (!await ui.confirm({ title: `Remove ${name}?`, body: 'Apps that deploy from its private repositories stay up but cannot deploy again until you choose another account.', confirmLabel: 'Remove' })) return;
    setBusy(id);
    try { await api.del(`/v1/apps/connections/${id}`, { quiet: true }); } catch (e) { ui.toast.error(errText(e)); }
    await load();
    setBusy('');
  };
  if (!conns) return error ? <LoadError what="your GitHub accounts" error={error} retry={load} /> : <RowsSkeleton rows={2} />;
  const button = installable && <Button variant="accent" onClick={() => connect()}><GithubMark size={14} />{conns.length ? 'Connect another account' : 'Connect GitHub'}</Button>;
  if (!conns.length) {
    return <Blank icon={<GithubMark size={28} />} title="No GitHub account connected" action={button}>
      {installable ? 'Connect one to pick from your repositories, private ones too.' : 'Public repositories deploy by URL. For a private one, add an access token when you create the app.'}</Blank>;
  }
  return (
    <>
      <div className="ap-hrow"><Crumbs items={[{ label: 'Apps', href: '#apps' }, { label: 'GitHub accounts' }]} />{button}</div>
      <ul className="ap-rows" aria-label="GitHub accounts">
        {conns.map((c) => {
          const name = c.account_login || c.name || 'GitHub';
          return (
            <li key={c.id} className="ap-row ap-row-conn">
              <GithubMark size={18} />
              <span className="ap-row-main"><span className="ap-row-name">{name}</span><span className="ap-meta">{c.kind === 'pat' ? 'Access token' : 'GitHub App'}</span></span>
              <Button size="sm" variant="ghost" icon disabled={busy === c.id} aria-label={`Remove ${name}`} title="Remove" onClick={() => remove(c.id, name)}><Trash aria-hidden /></Button>
            </li>
          );
        })}
      </ul>
    </>
  );
}
