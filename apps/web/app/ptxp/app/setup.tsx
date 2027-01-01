'use client';

// Your setup: what onboarding moved, from /.pt/manifest.json on the home volume
// (what was imported and when, which repositories live on which box, the default
// agent), and the link policy: what a box may do on your computer. The policy
// lives only on the computer (~/.config/platinum/link.json), so this page explains
// it and names the `ptxp link` flags; it never reads or sets it.
// No manifest = onboarding has not run: the CTA.

import React, { useCallback, useEffect, useState } from 'react';
import { type Box, type Manifest, INSTALL_CMD, LINK_POLICY, MANIFEST_PATH, errText, fmtWhen, parseManifest, readText } from './lib';
import { CopyCmd, Dots, ErrorLine, Label, cx } from './ui';

// Every kind onboarding knows, in the order it asks (contract: Credentials).
const KINDS: [string, string, string][] = [
  ['claude', 'Claude Code', 'login, settings, projects, memory'],
  ['codex', 'Codex', 'auth, config, prompts'],
  ['opencode', 'opencode', 'config and auth'],
  ['pi', 'pi', '~/.pi'],
  ['gh', 'GitHub CLI', 'token in ~/.config/gh'],
  ['git', 'git', 'identity and aliases'],
  ['aws', 'AWS', 'config and credentials'],
  ['ssh', 'SSH', 'a key for the box'],
];

export function SetupSection({ vol, boxes, onManifest }: { vol: string; boxes: Box[]; onManifest?: (m: Manifest | null) => void }) {
  const [state, setState] = useState<{ m: Manifest | null; bad?: boolean } | null>(null);
  const [err, setErr] = useState('');
  const load = useCallback(async () => {
    setErr('');
    try {
      const t = await readText(vol, MANIFEST_PATH);
      const m = t == null ? null : parseManifest(t);
      setState({ m, bad: t != null && !m });
      onManifest?.(m);
    } catch (e: any) {
      // no home volume at all is the same as no onboarding
      if (e?.status === 404 || e?.body?.code === 'volume_not_found') { setState({ m: null }); onManifest?.(null); return; }
      setErr(errText(e));
    }
  }, [vol, onManifest]);
  useEffect(() => { load(); }, [load]);

  if (err) return <ErrorLine onRetry={load}>{err}</ErrorLine>;
  if (!state) return <div className="flex h-40 items-center justify-center border border-[var(--x-line)] bg-[var(--x-panel)]"><Dots label="reading your setup" /></div>;
  const m = state.m;
  if (!m) {
    return (
      <div className="border border-[var(--x-line)] bg-[var(--x-panel)] px-5 py-12 sm:px-10">
        <Label>{state.bad ? 'Setup record unreadable' : 'Not onboarded yet'}</Label>
        <p className="mt-3 max-w-lg text-[14px] leading-relaxed text-[var(--x-dim)]">
          {state.bad
            ? <>The record at <code className="text-[var(--x-fg)]">~{MANIFEST_PATH}</code> is not valid JSON. Run <code className="text-[var(--x-fg)]">ptxp</code> again to rewrite it.</>
            : <>Run <code className="text-[var(--x-fg)]">ptxp</code> on your own machine. It shows what it found, asks before moving each kind, and records it here.</>}
        </p>
        <CopyCmd cmd={INSTALL_CMD} className="mt-6 max-w-xl" />
        <div className="mt-10"><LinkPolicy /></div>
      </div>
    );
  }

  const imported = new Map((m.imported || []).map((x) => [x.kind, x]));
  const known = new Set(KINDS.map((k) => k[0]));
  const extra = (m.imported || []).filter((x) => !known.has(x.kind));
  const boxNames = new Set(boxes.map((b) => b.name));
  return (
    <div>
    <div className="grid grid-cols-1 gap-px border border-[var(--x-line)] bg-[var(--x-line)] lg:grid-cols-[1fr_1.2fr]">
      <section className="bg-[var(--x-panel)] p-5">
        <Label>Moved from</Label>
        <div className="mt-2 text-[18px] font-light tracking-tight text-[var(--x-fg)]">
          {m.source?.hostname || 'your machine'}
        </div>
        <div className="mt-1 text-[11px] text-[var(--x-mut)]">
          {[m.source?.user, m.source?.os].filter(Boolean).join(' · ')}{m.updated_at || m.created_at ? ` · ${fmtWhen(m.updated_at || m.created_at)}` : ''}
        </div>
        {m.default_agent && (
          <div className="mt-5 flex items-center gap-3 border border-[var(--x-line)] bg-[var(--x-sunk)] px-3 py-2.5">
            <Label>default agent</Label>
            <span className="text-[13px] text-[var(--x-fg)]">{KINDS.find((k) => k[0] === m.default_agent)?.[1] || m.default_agent}</span>
          </div>
        )}
        <ul className="mt-5 divide-y divide-[var(--x-line)] border-y border-[var(--x-line)]">
          {[...KINDS.map(([k, label, what]) => ({ k, label, what })), ...extra.map((x) => ({ k: x.kind, label: x.kind, what: '' }))].map(({ k, label, what }) => {
            const hit = imported.get(k);
            return (
              <li key={k} className="flex items-center gap-3 py-2.5">
                <span className={cx('h-1.5 w-1.5 shrink-0', hit ? 'bg-[var(--x-accent)]' : 'bg-[var(--x-line)]')} />
                <div className="min-w-0 flex-1">
                  <div className={cx('text-[13px]', hit ? 'text-[var(--x-fg)]' : 'text-[var(--x-mut)]')}>{label}</div>
                  <div className="truncate text-[11px] text-[var(--x-mut)]" title={hit?.paths?.join(', ')}>{hit?.paths?.length ? hit.paths.join(', ') : what}</div>
                </div>
                <span className="shrink-0 text-[10px] uppercase tracking-[0.18em] text-[var(--x-mut)]">{hit ? (hit.at ? fmtWhen(hit.at) : 'moved') : 'skipped'}</span>
              </li>
            );
          })}
        </ul>
      </section>
      <section className="min-w-0 bg-[var(--x-panel)] p-5">
        <Label>Repositories</Label>
        {!m.repos?.length ? (
          <p className="mt-3 text-[12px] leading-relaxed text-[var(--x-mut)]">None moved yet. <code className="text-[var(--x-dim)]">ptxp move &lt;path&gt;</code> moves a local repo onto a box.</p>
        ) : (
          <ul className="mt-3 divide-y divide-[var(--x-line)] border-y border-[var(--x-line)]">
            {m.repos.map((r) => (
              <li key={`${r.box}/${r.name}`} className="flex min-w-0 items-start gap-3 py-3">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px] text-[var(--x-fg)]">{r.name}</div>
                  <div className="truncate text-[11px] text-[var(--x-mut)]" title={r.remote}>{r.remote || 'no remote'}{r.branch ? ` · ${r.branch}` : ''}</div>
                  {!!r.dirty_files && <div className="mt-0.5 text-[11px] text-[var(--x-dim)]"><span className="text-[var(--x-warn)]">!</span> {r.dirty_files} uncommitted file{r.dirty_files === 1 ? '' : 's'} carried over</div>}
                </div>
                <div className="shrink-0 text-right">
                  <div className={cx('text-[12px]', r.box && boxNames.has(r.box) ? 'text-[var(--x-dim)]' : 'text-[var(--x-mut)] line-through')}>{r.box || '—'}</div>
                  <div className="text-[10px] text-[var(--x-faint)]">/work/{r.name}</div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
    <div className="mt-6 border border-[var(--x-line)] bg-[var(--x-panel)] p-5"><LinkPolicy /></div>
    </div>
  );
}

/** The link: what a box may do on this computer, and the flags that change it. */
function LinkPolicy() {
  return (
    <section>
      <div className="flex flex-wrap items-baseline gap-x-3">
        <Label>Your computer, from a box</Label>
        <span className="text-[11px] text-[var(--x-mut)]">set on your computer with <code className="text-[var(--x-dim)]">ptxp link</code></span>
      </div>
      <p className="mt-3 max-w-2xl text-[13px] leading-relaxed text-[var(--x-dim)]">
        While a terminal is open, <code className="text-[var(--x-fg)]">ptxp</code> links your computer to the box: every port the box listens on
        is on your <code className="text-[var(--x-fg)]">localhost</code> at the same number, and the box can reach back through{' '}
        <code className="text-[var(--x-fg)]">ptxp local</code> for what you allow. The answer you gave at onboarding is stored only on your computer,
        in <code className="text-[var(--x-fg)]">~/.config/platinum/link.json</code>; every request is checked there, against it.
      </p>
      <ul className="mt-4 divide-y divide-[var(--x-line)] border-y border-[var(--x-line)]">
        {LINK_POLICY.map((p) => (
          <li key={p.key} className="grid grid-cols-[5.5rem_1fr] gap-x-3 gap-y-1 py-3 sm:grid-cols-[7rem_1fr_auto] sm:items-center">
            <div className="text-[13px] text-[var(--x-fg)]">{p.key}</div>
            <div className="min-w-0 text-[12px] leading-relaxed text-[var(--x-mut)]">{p.what}</div>
            <div className="col-start-2 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[11px] sm:col-start-3 sm:justify-end">
              <span className="uppercase tracking-[0.18em] text-[var(--x-mut)]">default {p.dflt}</span>
              <code className="truncate text-[var(--x-dim)]" title={p.off ? `${p.on}  ·  ${p.off}` : p.on}>{p.on}</code>
            </div>
          </li>
        ))}
      </ul>
      <p className="mt-3 text-[11px] leading-relaxed text-[var(--x-mut)]">
        <code className="text-[var(--x-dim)]">ptxp link --status</code>{' '}prints the policy and whether the link runs. Ports below 1024 and the link&apos;s own 47000 are never forwarded.
        The internet side is gated by a private preview token, and each request carries a per-link secret.
      </p>
    </section>
  );
}
