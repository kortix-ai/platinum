'use client';

// What the previews of an app cost and are given: the cost first, then the switch, then their variables. Turning them on
// and off goes through the save bar like every other edit, and that says once more what it costs, or deletes.

import { useRef, type ReactNode } from 'react';
import { ArrowLeft, Cpu, GlobeSimple, Lock, MoonStars, Prohibit, Stack, Warning } from '@phosphor-icons/react';
import { AddIcon } from '@/components/add-icon';
import { GithubMark } from '@/components/github-mark';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/choice';
import { leftOut, OPENED_BY, previewsDraft, previewSize, previewsPatch, PULL_NEEDS, pullCost, repoOf, withSetup, type Blocked, type Previews, type PreviewsDraft } from '@/lib/appPreviews';
import { appsHref, envProblem, fmtSleep, looksSecret, type App, type EnvMask, type EnvRow } from '@/lib/apps';
import { usd } from '@/lib/pricing';
import { go, LinkButton, More, useApps, type Draft } from './parts';
import { EnvEditor } from './env-editor';
import { BlockedNote } from './previews-page';
import { Fields, SaveBar } from './settings';

export function PreviewsSetup({ app, d, blocked, form, domains }: { app: App; d: Previews; blocked: Blocked | null; form: Draft<PreviewsDraft>; domains: number }) {
  const { api, ui } = useApps();
  const { draft, saving, err } = form;
  const base = previewsDraft(draft?.from ?? d), f = draft ?? base, there = d.pull_requests.filter((p) => p.preview).length;
  // Paused ones are not on, whatever was chosen once.
  const is = d.enabled && !blocked?.paused, on = f.on ?? is, cost = pullCost(d.estimate), repo = repoOf(app), list = appsHref({ page: 'app', id: app.id, tab: 'previews' }), mode = app.access_mode ?? 'public';
  const edit = (p: Partial<PreviewsDraft>) => {
    const next = { ...f, ...p }, begun = next.run.length !== base.run.length || next.build.length !== base.build.length;   // a row still blank is kept
    form.edit(begun || Object.keys(previewsPatch(next)).length ? next : null);
  };
  const save = async () => {
    const problem = envProblem(f.run) || envProblem(f.build);
    if (problem) { form.refuse(problem); return; }
    if (!await form.save(() => api.patch(`/v1/apps/${app.id}`, { previews: previewsPatch(f) }, { quiet: true }), (now) => withSetup(now, f))) return;
    ui.toast.success(f.on === null ? 'Saved' : f.on ? 'Previews are on' : 'Previews are off');
    if (f.on !== null) go(list);
  };
  return (
    <div className="ap-form ap-form-wide">
      {d.enabled && <div className="ap-pr-back"><LinkButton size="sm" variant="ghost" href={list}><ArrowLeft aria-hidden />Back to the list</LinkButton></div>}
      {blocked && <BlockedNote of={blocked}>{blocked.paused && f.on !== false && <Button size="sm" variant={blocked.link ? 'ghost' : 'secondary'} onClick={() => edit({ on: false })}>Turn off</Button>}</BlockedNote>}
      <section className="ap-prs-price" aria-label="Cost">
        <p className="ap-prs-sum">About <strong className="tabular-nums">{cost}</strong> per pull request</p>
        <p>For {PULL_NEEDS.hours} hours of use, {PULL_NEEDS.minutes} build minutes and {PULL_NEEDS.days} days asleep. <strong>There is no monthly maximum.</strong></p>
        <More label="Prices and limits">
          <Facts of={[
            ['Awake', `${usd(d.estimate.running_usd_per_hour)} an hour`], ['Asleep', `${usd(d.estimate.asleep_usd_per_day)} a day`], ['Build', `${usd(d.estimate.build_usd_per_minute)} a minute, ${d.limits.minutes_per_build} at most`],
            ['Organization, at once', `${d.limits.organization_at_once} previews`], ['Organization, in 24 hours', `${d.limits.deploys_per_day} deploys, ${d.limits.build_minutes_per_day} build minutes`], ['Deleted', `${d.limits.keep_days} days after its last deploy`],
          ]} />
          <p className="ap-sub">{d.estimate.note}</p>
        </More>
      </section>
      <Fields busy={saving}>
        <section>
          <Switch label={<span className="font-medium">A preview for every pull request into {app.source?.kind === 'git' && app.source.ref ? app.source.ref : 'the default branch'}</span>} checked={on} disabled={!on && !!blocked?.off}
            onChange={(e) => edit({ on: e.target.checked === is ? null : e.target.checked })} />
          <Facts of={[
            ['Repository', repo, <GithubMark key="i" size={15} />], ['Size', previewSize(d.estimate), <Cpu key="i" size={15} aria-hidden />], ['Up at once', `${d.limits.at_once} of this app`, <Stack key="i" size={15} aria-hidden />],
            ['Sleep', fmtSleep(d.limits.sleep_after_minutes), <MoonStars key="i" size={15} aria-hidden />], ['Who can open one', OPENED_BY[mode], mode === 'public' ? <GlobeSimple key="i" size={15} aria-hidden /> : <Lock key="i" size={15} aria-hidden />],
            ['Left out', leftOut(app, domains), <Prohibit key="i" size={15} aria-hidden />],
          ]} />
        </section>
        <section><h2 className="ap-h">Variables for previews</h2>
          <p className="ap-pr-warn"><Warning size={16} weight="fill" aria-hidden />Anyone who can push a branch to {repo}, bots included, can run code with these variables.</p>
          <Vars label="Variables for previews" rows={f.run} own={d.missing.runtime_env} app={app.runtime_env} onChange={(run) => edit({ run })} /></section>
        <section><h2 className="ap-h">Build variables for previews</h2>
          <Vars label="Build variables for previews" rows={f.build} own={d.missing.build_env} app={app.build_env} onChange={(build) => edit({ build })} /></section>
      </Fields>
      <SaveBar show={!!draft} busy={saving} deploys={false} err={err} onSave={save} onReset={() => form.edit(null)}
        say={f.on ? `About ${cost} per pull request. There is no monthly maximum.` : f.on === false ? `${there === 1 ? '1 preview is' : `${there || 'No'} previews are`} deleted. The variables stay.` : is ? 'Each preview gets these with its next deploy.' : undefined}
        label={f.on === null ? undefined : `Turn ${f.on ? 'on' : 'off'} previews`} />
    </div>
  );
}

const Facts = ({ of }: { of: Array<[string, string, ReactNode?]> }) => (
  <dl className="ap-facts ap-pr-facts">{of.map(([name, value, icon]) => <div key={name}><dt>{name}</dt><dd>{icon}<span>{value}</span></dd></div>)}</dl>
);

/** Variables as rows, and under them the names that only the app itself has: one press starts a row, secret if it is one there. */
function Vars({ label, rows, own, app, onChange }: { label: string; rows: EnvRow[]; own: string[]; app?: EnvMask; onChange: (rows: EnvRow[]) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const left = own.filter((key) => !rows.some((r) => r.key.trim() === key));
  const add = (key: string) => {
    onChange([...rows, { key, value: '', secret: app?.[key]?.secret ?? looksSecret(key) }]);
    requestAnimationFrame(() => [...(box.current?.querySelectorAll<HTMLElement>('[data-env-val]') ?? [])].at(-1)?.focus());
  };
  return (
    <div className="ap-pr-vars" ref={box}>
      <EnvEditor label={label} rows={rows} runtime onChange={onChange} />
      {left.length > 0 && <div className="ap-pr-own" role="group" aria-label="Only in production"><span>Only in production</span>{left.map((key) => <Button key={key} size="sm" onClick={() => add(key)}><AddIcon /><code>{key}</code></Button>)}</div>}
    </div>
  );
}
