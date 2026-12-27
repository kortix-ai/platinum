'use client';

// Apps: a Docker image or a repository behind a permanent URL (the flag-gated /v1/apps API). Four pages, each with its
// own address in the hash (lib/apps.ts): the list, New app, one app, and one deployment. page.tsx mounts this only when
// me.features.appsEnabled is on and hands over its API client and shared confirm, toast and search field.

import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { AddIcon } from '@/components/add-icon';
import { Skeleton } from '@/components/ui/feedback';
import { appsHref, sourceLabel, type App } from '@/lib/apps';
import { Ago, AppsProvider, AppUrl, Blank, LinkButton, LoadError, SourceMark, StaleNote, StateBadge, useApps, useAppsRoute, useLive, type Ctx } from './parts';
import { AppPage } from './app-page';
import { AllDeployments, GithubAccounts } from './across';
import { FirstRun } from './first-run';
import { NewApp } from './new-app';
import './apps.css';

/** `login`: the CLI's sign-in for this organization and API (lib/agent-guide.ts). */
export function AppsTab({ api, ui, telemetry, login }: Ctx & { login: string }) {
  const route = useAppsRoute();
  // Opening another page starts at its top; the dashboard scrolls inside its own pane, which would stay where it was.
  const where = route.page === 'app' ? `${route.id}/${route.tab}` : route.page === 'deployment' ? route.deployment : route.page;
  useEffect(() => { document.querySelector('.dx-main')?.scrollTo(0, 0); }, [where]);
  return (
    <AppsProvider value={{ api, ui, telemetry }}>
      {route.page === 'list' ? <AppsList login={login} /> : route.page === 'new' ? <NewApp /> : route.page === 'deployments' ? <AllDeployments /> : route.page === 'github' ? <GithubAccounts /> : <AppPage key={route.id} route={route} />}
    </AppsProvider>
  );
}

/** The Apps pages of one organization. After a switch nothing of the last one stays on screen, and the address of its app
 *  gives way to the list before anything asks for that app again. */
export function OfOrg({ org, children }: { org: string; children: ReactNode }) {
  const route = useAppsRoute(), [shown, setShown] = useState(org);
  const foreign = shown !== org && 'id' in route;
  useEffect(() => {
    if (foreign) window.location.hash = appsHref({ page: 'list' });
    else setShown(org);
  }, [org, foreign]);
  return foreign ? null : <Fragment key={org}>{children}</Fragment>;
}

const NewAppButton = () => <LinkButton variant="accent" href={appsHref({ page: 'new' })}><AddIcon />New app</LinkButton>;

function AppsList({ login }: { login: string }) {
  const { api, ui } = useApps();
  const [q, setQ] = useState('');
  const { data, error, reload } = useLive<App[]>('apps', async () => { const r = await api.get('/v1/apps', { quiet: true }); return Array.isArray(r) ? r : []; },
    (rows) => rows?.some((a) => a.state === 'deploying') ? 4000 : 20_000);

  if (!data && error) return <LoadError what="your apps" error={error} retry={reload} />;
  if (data && !data.length) return <FirstRun login={login} />;
  const needle = q.trim().toLowerCase();
  const rows = (data ?? []).filter((a) => !needle || [a.slug, a.name, sourceLabel(a.source), a.url].some((v) => v?.toLowerCase().includes(needle)));
  return (
    <>
      <div className="mb-4 flex items-center gap-2">
        <div className="min-w-0 flex-1 sm:mr-auto sm:max-w-[320px]"><ui.SearchInput value={q} onChange={setQ} placeholder="Search apps…" /></div>
        <NewAppButton />
      </div>
      {error && <StaleNote error={error} retry={reload} />}
      {!data ? <RowsSkeleton /> : rows.length ? (
        <ul className="ap-rows" aria-label="Apps">
          {rows.map((a) => (
            <li key={a.id} className="ap-row ap-row-app">
              <span className="ap-row-main">
                <a className="ap-row-link" href={appsHref({ page: 'app', id: a.id, tab: 'overview' })}>{a.name || a.slug}</a>
                <AppUrl app={a} className="ap-row-url" />
              </span>
              <span className="ap-row-state"><StateBadge app={a} /></span>
              <span className="ap-row-src ap-meta-item">{sourceLabel(a.source) && <><SourceMark source={a.source} size={15} /><span className="truncate">{sourceLabel(a.source)}</span></>}</span>
              <span className="ap-row-age"><Ago at={a.updatedAt || a.createdAt} /></span>
            </li>
          ))}
        </ul>
      ) : <Blank title="No apps match that search" />}
    </>
  );
}

export function RowsSkeleton({ rows = 5 }: { rows?: number }) {
  return (
    <div className="ap-rows" role="status" aria-label="Loading">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="ap-row flex"><span className="flex flex-1 flex-col gap-2"><Skeleton width={120 + (i % 3) * 40} height={14} /><Skeleton width={220 - (i % 2) * 50} height={12} /></span></div>
      ))}
    </div>
  );
}
