'use client';

// Where an app's code comes from: a repository (from a connected GitHub account, or by URL) or a Docker image. New app
// and Settings share these fields.

import { useCallback, useEffect, useRef, useState } from 'react';
import { GithubMark } from '@/components/github-mark';
import { PlatinumSelect } from '@/components/platinum-select';
import { Button } from '@/components/ui/button';
import { Combobox } from '@/components/ui/combobox';
import { Field, Input } from '@/components/ui/field';
import { errText, imageProblem, normalizeRepo, repoLooksValid, type AppSource } from '@/lib/apps';
import { useApps } from './parts';

export type SourceForm = { kind: 'git' | 'image'; repo: string; ref: string; subdir: string; dockerfile: string; connection: string; token: string; hasToken: boolean; image: string };

export const formOf = (s?: AppSource | null): SourceForm => {
  const g = s?.kind === 'git' ? s : undefined;
  return { kind: s?.kind === 'image' ? 'image' : 'git', repo: g?.repo ?? '', ref: g?.ref ?? '', subdir: g?.subdir ?? '', dockerfile: g?.dockerfile ?? '', connection: g?.connection_id ?? '', token: '', hasToken: !!g?.has_token, image: s?.kind === 'image' ? s.image : '' };
};
export function sourceOf(f: SourceForm) {
  if (f.kind === 'image') return { kind: 'image' as const, image: f.image.trim() };
  const t = (v: string) => v.trim() || undefined;
  return {
    kind: 'git' as const, repo: normalizeRepo(f.repo), ref: t(f.ref), subdir: t(f.subdir)?.replace(/^\/+|\/+$/g, '') || undefined, dockerfile: t(f.dockerfile),
    ...(f.connection ? { connection_id: f.connection } : f.token ? { token: f.token } : {}),
  };
}
export function sourceProblem(f: SourceForm): string | null {
  if (f.kind === 'image') return !f.image.trim() ? 'Enter an image.' : imageProblem(f.image);
  return !f.repo.trim() ? 'Choose a repository.' : repoLooksValid(f.repo) ? null : 'Enter a repository like https://github.com/owner/repo.';
}

type Connection = { id: string; kind: string; name?: string; account_login?: string };
type Repo = { full_name: string; private: boolean; default_branch?: string; clone_url?: string };
const sameRepo = (a: string, b: string) => a.replace(/\.git$/, '').toLowerCase() === b.replace(/\.git$/, '').toLowerCase();

export function SourceFields({ form, onChange, showErrors }: { form: SourceForm; onChange: (patch: Partial<SourceForm>) => void; showErrors?: boolean }) {
  const { api, ui } = useApps();
  const [conns, setConns] = useState<Connection[] | null>(null);
  const [installable, setInstallable] = useState(false);
  const [repos, setRepos] = useState<{ of: string; rows: Repo[]; error?: string } | null>(null);
  const [priv, setPriv] = useState(form.hasToken);
  const latest = useRef({ form, onChange });
  latest.current = { form, onChange };

  const load = useCallback(() => api.get('/v1/apps/connections', { quiet: true }).then((r: any) => { setInstallable(!!r?.github_app?.configured); setConns(r?.connections ?? []); return r?.connections ?? []; }).catch(() => { setConns([]); return []; }), [api]);
  // A connected account is the better default than typing a URL, so a blank form starts on the first one.
  useEffect(() => { if (form.kind === 'git' && !conns) load().then((c: Connection[]) => { const l = latest.current; if (c.length && !l.form.repo && !l.form.connection) l.onChange({ connection: c[0].id }); }); }, [form.kind]);
  useEffect(() => {
    const of = form.connection;
    if (form.kind !== 'git' || !of) return;
    let dead = false;
    api.get(`/v1/apps/connections/${of}/repos`, { quiet: true }).then((r: any) => { if (!dead) setRepos({ of, rows: r?.repos ?? [] }); }).catch((e: any) => { if (!dead) setRepos({ of, rows: [], error: errText(e) }); });
    return () => { dead = true; };
  }, [form.kind, form.connection]);

  const poll = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  useEffect(() => () => clearInterval(poll.current), []);
  const connect = async () => {
    try {
      const r = await api.get('/v1/apps/github/install', { quiet: true });
      if (!r?.url) return;
      window.open(r.url, 'gh-connect', 'width=1020,height=720');
      const had = conns?.length ?? 0, until = Date.now() + 3 * 60_000;
      clearInterval(poll.current);
      poll.current = setInterval(async () => {   // the popup finishes on GitHub: the new account shows up here
        const c: Connection[] = await load();
        if (c.length > had) onChange({ connection: c[0].id, repo: '', ref: '' });
        if (c.length > had || Date.now() > until) clearInterval(poll.current);
      }, 2000);
    } catch (e) { ui.toast.error(errText(e)); }
  };

  if (form.kind === 'image') {
    const bad = imageProblem(form.image);
    return <Field label="Image" error={(showErrors || form.image.length > 3) && bad ? bad : showErrors && !form.image.trim() ? 'Enter an image.' : undefined}>
      <Input value={form.image} placeholder="ghcr.io/owner/app:1.2.3" spellCheck={false} autoComplete="off" autoCapitalize="none" onChange={(e) => onChange({ image: e.target.value })} /></Field>;
  }
  const mine = repos?.of === form.connection ? repos : null;
  const pick = mine?.rows.map((r) => ({ value: r.clone_url || `https://github.com/${r.full_name}`, label: r.full_name, hint: r.private ? 'Private' : undefined })) ?? [];
  // A saved repository the list does not hold (renamed, access removed) still shows as what it is.
  if (form.repo && form.connection && !pick.some((p) => sameRepo(p.value, form.repo))) pick.unshift({ value: form.repo, label: form.repo.replace(/^https?:\/\/(github\.com\/)?/, '').replace(/\.git$/, ''), hint: undefined });
  const repoErr = showErrors || (form.repo.length > 12 && !form.connection) ? sourceProblem(form) ?? undefined : undefined;
  return (
    <>
      {!!conns?.length && (
        <Field label="Account">
          <PlatinumSelect className="input w-full" value={form.connection} onChange={(e) => onChange({ connection: e.target.value, repo: '', ref: '', token: '', hasToken: false })}>
            {conns.map((c) => <option key={c.id} value={c.id}>{c.account_login || c.name || 'GitHub'}</option>)}
            <option value="">Another repository, by URL</option>
          </PlatinumSelect>
        </Field>
      )}
      <div className="ap-two">
        {form.connection ? (
          <Field label="Repository" error={mine?.error ? `The repository list did not load: ${mine.error}` : repoErr}>
            <Combobox options={pick} value={pick.find((p) => sameRepo(p.value, form.repo))?.value ?? null} placeholder={mine ? 'Search repositories' : 'Loading repositories…'} emptyText={mine ? 'No repository matches.' : 'Loading…'}
              onValueChange={(v) => onChange({ repo: v ?? '', ref: (v && mine?.rows.find((r) => (r.clone_url || `https://github.com/${r.full_name}`) === v)?.default_branch) || '' })} />
          </Field>
        ) : (
          <Field label="Repository" error={repoErr}>
            <Input value={form.repo} placeholder="https://github.com/owner/repo" spellCheck={false} autoComplete="off" autoCapitalize="none" inputMode="url" onChange={(e) => onChange({ repo: e.target.value })} />
          </Field>
        )}
        <Field label="Branch"><Input value={form.ref} placeholder="Default branch" spellCheck={false} autoComplete="off" autoCapitalize="none" onChange={(e) => onChange({ ref: e.target.value })} /></Field>
      </div>
      {!form.connection && priv && <Field label="Access token" help="Needs read access to the repository’s contents. Stored encrypted and used only to clone.">
        <Input type="password" value={form.token} placeholder={form.hasToken ? 'Stored. Leave empty to keep it.' : 'github_pat_…'} autoComplete="off" onChange={(e) => onChange({ token: e.target.value })} /></Field>}
      {(!form.connection && !priv || installable) && (
        <div className="flex flex-wrap items-center gap-2">
          {installable && <Button size="sm" onClick={connect}><GithubMark size={14} />{conns?.length ? 'Connect another account' : 'Connect GitHub'}</Button>}
          {!form.connection && !priv && <Button size="sm" variant="ghost" onClick={() => setPriv(true)}>Private repository</Button>}
        </div>
      )}
    </>
  );
}
