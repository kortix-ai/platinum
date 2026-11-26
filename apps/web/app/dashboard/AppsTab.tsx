// @ts-nocheck — verbatim React.createElement port matching the dashboard's
// untyped style (see page.tsx header). Strict types come in the redesign pass.
'use client';

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unused-vars, react-hooks/exhaustive-deps, react/no-unescaped-entities */

// ── EXPERIMENTAL on-demand app deployments (dashboard tab) ──────────────────
// Drives the flag-gated /v1/apps API. An App = a persistent, edge-exposed VM
// built from a Docker image (or a build context), carrying deployment env,
// behind a stable <slug>.apps.<domain> URL, with blue-green rollout.
//
// ISOLATED + REMOVABLE: this whole file plus the two wiring lines in page.tsx
// (the import + the `tab === 'apps'` route) and the one sidebar nav entry are
import { Alert as UiAlert } from '@/components/ui/feedback';
import { ToneBadge } from '@/components/tone-badge';
import { reportPageError } from '@/lib/page-error';
// the entire frontend footprint. The tab only renders when
// me.features.appsEnabled is true (fed by the same flags.apps_enabled backend
// flag), so it hides fleet-wide when apps are disabled. Delete this file + the
// three wiring lines and the feature is gone from the UI with zero residue.
//
// It imports NOTHING app-specific from page.tsx beyond generic UI primitives
// (Modal, Ico, badges, confirm/toast, fmtDate) passed in via the `ui` prop, so
// the core dashboard never depends on this module.

import React, { useEffect, useState, useMemo, useCallback } from 'react';
import { InlineError } from '@/components/inline-error';
import { BusyLabel } from '@/components/busy-label';
import { AddIcon } from '@/components/add-icon';
import { envPairsFrom, mergeEnvPairs } from '@/lib/dotenv';
import { ArrowClockwise, ArrowLeft, ArrowSquareOut, CaretRight, CopySimple, Link as LinkIcon, MagnifyingGlass, Pause, Play, RocketLaunch, Stop } from '@phosphor-icons/react';
import { PlatinumSelect } from '@/components/platinum-select';
import { NumberField } from '@/components/ui/number-input';
import { Button } from '@/components/ui/button';
import { Frame } from '@/components/ui/data';
import { Input, InputGroup } from '@/components/ui/field';

const h = React.createElement as any;

// ── env key/value/secret editor ─────────────────────────────────────────────
// A minimal editor for {KEY: {value, secret?}} maps. Secrets are write-only:
// on an existing app the API masks them ({secret:true, no value}), so we render
// a "•••• (set)" placeholder and only send a new value if the user re-enters
// one. Reused for both BUILD variables and ENVIRONMENT variables.
function EnvEditor({ ui, rows, onChange, kind }) {
  const set = (i, patch) => onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const add = () => onChange([...rows, { key: '', value: '', secret: false, sealed: false, touched: true }]);
  const rm = (i) => onChange(rows.filter((_, j) => j !== i));
  // KEY=value text (pasted, or typed into a key then Enter / leaving it) spreads into rows (lib/dotenv.ts).
  // New rows are plain and touched; a row whose key already exists takes the new value.
  // `clear`: the row typed as KEY=value becomes the pairs, so it is emptied first and the first pair takes its place.
  const spread = (i, pairs, clear = false) => {
    const base = clear ? rows.map((r, j) => (j === i ? { ...r, key: '', value: '' } : r)) : rows;
    const { rows: merged } = mergeEnvPairs(base, i, pairs);
    onChange(merged.filter((m) => m.key || m.value).map((m) => ('secret' in m ? { ...m, touched: true } : { ...m, secret: false, sealed: false, touched: true })));
  };
  const onPaste = (i, field) => (e) => {
    const pairs = envPairsFrom(e.clipboardData.getData('text'), field);
    if (pairs) { e.preventDefault(); spread(i, pairs); }
  };
  const settleKey = (i) => { const pairs = envPairsFrom(rows[i]?.key || '', 'key'); if (pairs) spread(i, pairs, true); };
  return h('div', { className: 'space-y-2' },
    rows.length === 0 && h('div', { className: 'text-[12px] text-zinc-600' }, 'No variables. Add one, or paste KEY=value lines into a field.'),
    rows.map((r, i) => h('div', { key: i, className: 'flex items-center gap-2' },
      h(Input, {
        value: r.key, onChange: (e) => set(i, { key: e.target.value.trimStart() }),
        onPaste: onPaste(i, 'key'), onBlur: () => settleKey(i),
        onKeyDown: (e) => { if (e.key === 'Enter') { e.preventDefault(); settleKey(i); } },
        placeholder: 'KEY', spellCheck: false,
        className: 'flex-1', style: { minWidth: 0 },
      }),
      h(Input, {
        value: r.value,
        type: r.secret && !r.reveal ? 'password' : 'text',
        onChange: (e) => set(i, { value: e.target.value, touched: true }),
        onPaste: onPaste(i, 'value'),
        placeholder: r.sealed && !r.touched ? '•••• (set — leave blank to keep)' : 'value',
        spellCheck: false, autoComplete: 'off',
        className: 'flex-[2]', style: { minWidth: 0 },
      }),
      // BUILD variables are never secret at rest; only ENVIRONMENT vars get the
      // secret toggle (matches the backend: build_env is plain, runtime_env may
      // be encrypted).
      kind === 'runtime' && h(Button, {
        type: 'button', title: r.secret ? 'secret (encrypted at rest, write-only)' : 'mark as secret',
        'aria-label': r.secret ? 'secret (encrypted at rest, write-only)' : 'mark as secret',
        onClick: () => set(i, { secret: !r.secret }),
        variant: 'ghost', size: 'sm', icon: true, className: r.secret ? 'text-brand-400' : undefined,
      }, ui.Ico[r.secret ? 'eyeOff' : 'eye']?.()),
      h(Button, {
        type: 'button', title: 'remove', 'aria-label': 'remove', onClick: () => rm(i),
        variant: 'danger-ghost', size: 'sm', icon: true,
      }, ui.Ico.trash?.()),
    )),
    h(Button, { type: 'button', onClick: add, variant: 'secondary' }, h(AddIcon), 'Add variable'),
  );
}

// Map the API's masked env map → editor rows. { KEY: {secret:true} } (masked)
// becomes a sealed row; { KEY: {value} } becomes a plain row.
function envToRows(env) {
  return Object.entries(env || {}).map(([key, v]) => ({
    key,
    value: v && v.secret ? '' : (v?.value ?? ''),
    secret: !!(v && v.secret),
    sealed: !!(v && v.secret),      // value is masked/write-only on the server
    touched: false,
  }));
}
// Editor rows → the API's {KEY:{value,secret?}} shape. Sealed-and-untouched
// secret rows are OMITTED so we never overwrite a stored secret with a blank.
function rowsToEnv(rows) {
  const out = {};
  for (const r of rows) {
    const key = (r.key || '').trim();
    if (!key) continue;
    if (r.secret && r.sealed && !r.touched) continue;   // keep the stored secret
    out[key] = { value: r.value, ...(r.secret ? { secret: true } : {}) };
  }
  return out;
}
// True if any sealed secret was left untouched — those are preserved server-side.
function hasSealedUntouched(rows) {
  return rows.some((r) => r.secret && r.sealed && !r.touched);
}

// Short human label for a deploy source (image ref, repo owner/name, or build ctx).
function sourceLabel(source) {
  if (!source) return '—';
  if (source.kind === 'image') return source.image;
  if (source.kind === 'git') return (source.repo || '').replace(/^https?:\/\//, '').replace(/\.git$/, '') + (source.ref ? `#${source.ref}` : '');
  if (source.kind === 'source') return 'build context';
  return '—';
}

const stateTone = (s) => ({
  running: 'b-run', deploying: 'b-stop', created: 'b-mut',
  degraded: 'b-arch', stopped: 'b-mut', failed: 'b-err',
}[s] || 'b-mut');
const dplTone = (s) => ({
  live: 'b-run', healthy: 'b-run', building: 'b-stop', booting: 'b-stop',
  superseded: 'b-mut', failed: 'b-err',
}[s] || 'b-mut');

// ── apps list tab ───────────────────────────────────────────────────────────
export function AppsTab({ api, me, ui }) {
  const { Modal, Ico, confirm, toast, fmtDate } = ui;
  const [rows, setRows]   = useState([]);
  const [err, setErr]     = useState('');
  const [loading, setLoading] = useState(true);
  const [tick, setTick]   = useState(0);
  const [showNew, setShowNew] = useState(false);
  const [openId, setOpenId]   = useState(null);
  const [openView, setOpenView] = useState('releases');   // which detail tab to open on
  const [q, setQ] = useState('');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api.get('/v1/apps').then((r) => {
      if (cancelled) return;
      setRows(Array.isArray(r) ? r : []);
      setErr('');
    }).catch((e) => !cancelled && setErr(reportPageError(e, String(e?.message || e))))
      .finally(() => !cancelled && setLoading(false));
    return () => { cancelled = true; };
  }, [api, tick]);

  // Poll while any app is mid-rollout so state/url settle without a manual refresh.
  useEffect(() => {
    if (!rows.some((a) => a.state === 'deploying')) return;
    const id = setInterval(() => setTick((x) => x + 1), 4000);
    return () => clearInterval(id);
  }, [rows]);

  const del = async (a) => {
    if (!await confirm({
      title: `Delete app "${a.slug}"?`,
      body: 'The live VM is torn down and the URL is freed. This cannot be undone.',
      confirmWord: a.slug, confirmLabel: 'Delete', danger: true,
      action: () => api.del(`/v1/apps/${a.id}`),
    })) return;
    setTick((x) => x + 1);
  };

  // Search: name, slug, source and URL, case-insensitive.
  const needle = q.trim().toLowerCase();
  const shown = !needle ? rows : rows.filter((a) =>
    [a.slug, a.name, sourceLabel(a.source), a.url].some((v) => v && String(v).toLowerCase().includes(needle)));

  return h(React.Fragment, null,
    h('div', { className: 'flex items-center gap-2 mb-4' },
      h('div', { className: 'w-full sm:w-[320px] sm:mr-auto' },
        h(ui.SearchInput, { value: q, onChange: setQ, placeholder: 'Search apps…' })),
      h(Button, { onClick: () => setShowNew(true), variant: 'accent', className: 'whitespace-nowrap shrink-0' }, h(AddIcon), 'New app'),
    ),

    h(Frame, { className: 'overflow-x-auto' },
      h('table', { className: 'w-full data-table' },
        h('thead', { className: 'bg-zinc-950 text-zinc-500' },
          h('tr', null,
            h('th', null, 'app'),
            h('th', null, 'source'),
            h('th', null, 'url'),
            h('th', null, 'release'),
            h('th', null, 'state'),
            h('th', null, 'created'),
            h('th', { className: 'text-right' }, 'actions'),
          ),
        ),
        h('tbody', { className: 'divide-y divide-zinc-900' },
          loading && rows.length === 0
            ? h('tr', null, h('td', { colSpan: 7, className: 'py-8 text-center text-zinc-500' }, 'loading…'))
            : rows.length > 0 && shown.length === 0
              ? h('tr', null, h('td', { colSpan: 7, className: 'py-10 text-center text-zinc-500 text-[13px]' }, 'No apps match that search.'))
            : rows.length === 0
              ? h('tr', null, h('td', { colSpan: 7, className: 'py-10 text-center text-zinc-500' },
                  h('div', null,
                    h('div', { className: 'text-zinc-400 mb-1' }, 'No apps yet.'),
                    h('div', { className: 'text-[12px] text-zinc-600' }, 'deploy a Docker image behind a stable URL'))))
              : shown.map((a) => {
                const src = sourceLabel(a.source);
                return h('tr', { key: a.id, className: 'cursor-pointer hover:bg-zinc-950/40', onClick: () => setOpenId(a.id) },
                  h('td', { className: 'text-zinc-200 whitespace-nowrap' },
                    h('div', null, a.slug),
                    a.name && h('div', { className: 'text-[11px] text-zinc-600' }, a.name)),
                  h('td', { className: 'text-zinc-400 text-[13px] font-mono truncate', style: { maxWidth: 220 } }, src),
                  h('td', { className: 'text-[13px]' },
                    a.url
                      ? h('a', { href: a.url, target: '_blank', rel: 'noopener noreferrer',
                          onClick: (e) => e.stopPropagation(),
                          className: 'text-brand-400 hover:underline font-mono' },
                          a.url.replace(/^https?:\/\//, '').replace(/\/$/, ''))
                      : h('span', { className: 'text-zinc-600' }, '—')),
                  h('td', { className: 'text-zinc-500 text-[13px] tabular-nums' },
                    a.currentDeploymentId ? h(ToneBadge, { cls: 'b-run' }, 'live') : h('span', { className: 'text-zinc-600' }, 'no release')),
                  h('td', null, h(ToneBadge, { cls: stateTone(a.state) }, a.state)),
                  h('td', { className: 'text-zinc-500 text-[13px] whitespace-nowrap' }, fmtDate(a.createdAt || a.created_at)),
                  h('td', { className: 'text-right whitespace-nowrap', onClick: (e) => e.stopPropagation() },
                    h(Button, { variant: 'ghost', size: 'sm', icon: true, title: a.state === 'failed' ? 'build logs (why it failed)' : 'logs', 'aria-label': a.state === 'failed' ? 'build logs (why it failed)' : 'logs',
                      onClick: () => { setOpenView(a.state === 'running' ? 'logs' : a.state === 'failed' ? 'build' : 'releases'); setOpenId(a.id); } }, Ico.scroll?.()),
                    h(Button, { variant: 'ghost', size: 'sm', icon: true, title: 'deploy / redeploy', 'aria-label': 'deploy / redeploy',
                      onClick: () => api.post(`/v1/apps/${a.id}/deploy`).then(() => { toast.info('deploy queued'); setTick((x) => x + 1); }).catch(() => {}) }, Ico.refresh?.()),
                    h(Button, { variant: 'danger-ghost', size: 'sm', icon: true, title: 'delete app', 'aria-label': 'delete app', onClick: () => del(a) }, Ico.trash?.()),
                  ),
                );
              }),
        ),
      ),
    ),

    showNew && h(NewAppModal, { api, ui, onClose: () => setShowNew(false),
      onCreated: () => { setShowNew(false); setTick((x) => x + 1); } }),
    openId && h(AppDetailModal, { api, ui, appId: openId, initialView: openView,
      onClose: () => setOpenId(null), onChanged: () => setTick((x) => x + 1) }),
  );
}

// ── new-app modal (source-first wizard) ─────────────────────────────────────
// Three sources: a GitHub repo (clone → Dockerfile if present, else nixpacks
// framework auto-detect → build), a pinned Docker image, or a pre-uploaded
// build context. The source picker is a row of cards; the fields below adapt.
const SOURCES = [
  { k: 'git',    title: 'GitHub repo',    blurb: 'Clone and build a branch',             logo: ['github', 'ffffff'] },
  { k: 'image',  title: 'Docker image',   blurb: 'Run a pinned container image',         logo: ['docker', '2496ED'] },
  { k: 'source', title: 'Build context',  blurb: 'Build an uploaded Dockerfile context', icon: 'layers' },
];
// Sensible default port per source: git/nixpacks apps usually listen on 3000
// (Node/Next), a bare image is more often 8080. Health path stays "/".
const DEFAULT_PORT = { git: 3000, image: 8080, source: 8080 };

// A brand mark drawn in the current text colour: the Simple Icons SVG used as a mask over currentColor, so it
// follows the theme and the selected state like the words beside it.
const MonoLogo = (slug, sz) => h('span', { 'aria-hidden': true, style: {
  display: 'inline-block', width: sz || 18, height: sz || 18, flexShrink: 0, backgroundColor: 'currentColor',
  WebkitMask: `url(https://cdn.simpleicons.org/${slug}) center / contain no-repeat`, mask: `url(https://cdn.simpleicons.org/${slug}) center / contain no-repeat`,
} });

// Brand logo via the Simple Icons CDN (monochrome SVG rendered in the brand
// hex) — no bundled assets. slug = simpleicons id, hex = 6-char colour.
const Logo = (slug, hex, sz) => h('img', {
  src: `https://cdn.simpleicons.org/${slug}/${hex || 'ffffff'}`,
  width: sz || 18, height: sz || 18, loading: 'lazy', alt: '', draggable: false,
  style: { display: 'block', flexShrink: 0 },
});

// One-click popular images — curated + web-verified (real pinned tag on Docker
// Hub, valid Simple Icons slug) AND deploy-tested on Platinum so each actually
// serves HTTP + passes the health gate zero-config. Pure databases/caches
// (postgres, redis…) are intentionally omitted: they aren't HTTP, need env, and
// have no TCP ingress in the app model. "Custom" covers any other image.
const POPULAR_IMAGES = [
  { key: 'nginx',     name: 'Nginx',     image: 'nginx:1.31.2',                port: 80,   iconSlug: 'nginx',         hex: '009639', blurb: 'Web server',            category: 'Web servers' },
  { key: 'caddy',     name: 'Caddy',     image: 'caddy:2.11.4',                port: 80,   iconSlug: 'caddy',         hex: '1F88C0', blurb: 'Auto-HTTPS web server', category: 'Web servers' },
  { key: 'wordpress', name: 'WordPress', image: 'wordpress:6.9.4-apache',      port: 80,   iconSlug: 'wordpress',     hex: '21759B', blurb: 'Popular CMS',           category: 'Apps' },
];

function NewAppModal({ api, ui, onClose, onCreated }) {
  const { Drawer, Ico } = ui;
  const [step, setStep]       = useState(1);          // 1 source · 2 configure
  const [kind, setKind]       = useState('git');
  const [repo, setRepo]       = useState('');
  const [gitRef, setGitRef]   = useState('');
  const [subdir, setSubdir]   = useState('');
  const [dockerfile, setDockerfile] = useState('');
  const [token, setToken]     = useState('');
  const [image, setImage]     = useState('');
  const [imgSearch, setImgSearch] = useState('');
  const [imgCustom, setImgCustom] = useState(false);
  const [ctxKey, setCtxKey]   = useState('');
  const [slug, setSlug]       = useState('');
  const [slugEdited, setSlugEdited] = useState(false);
  const [name, setName]       = useState('');
  const [port, setPort]       = useState(3000);
  const [portDirty, setPortDirty] = useState(false);
  const [healthPath, setHealthPath] = useState('/');
  const [cpu, setCpu]         = useState(2);
  const [ram, setRam]         = useState(2048);
  const [disk, setDisk]       = useState(4);
  const [region, setRegion]   = useState('');       // '' = any / default region
  const [regions, setRegions] = useState([]);
  const [buildRows, setBuildRows]   = useState([]);
  const [runtimeRows, setRuntimeRows] = useState([]);
  const [showToken, setShowToken] = useState(false);
  const [advSource, setAdvSource] = useState(false);
  const [editSlug, setEditSlug] = useState(false);
  const [advConfig, setAdvConfig] = useState(false);
  const [busy, setBusy]       = useState(false);
  const [err, setErr]         = useState('');

  // Reusable git connections → account + repo picker (Vercel/Qovery-style).
  const [conns, setConns]     = useState([]);
  const [ghApp, setGhApp]     = useState(null);
  const [connId, setConnId]   = useState('');       // '' = public / paste-URL
  const [repos, setRepos]     = useState([]);
  const [reposLoading, setReposLoading] = useState(false);
  const [patMode, setPatMode] = useState(false);
  const [patInput, setPatInput] = useState('');
  const [connBusy, setConnBusy] = useState(false);

  const loadConns = useCallback(() => api.get('/v1/apps/connections')
    .then((r) => { setConns(r?.connections || []); setGhApp(r?.github_app || null); })
    .catch(() => {}), [api]);
  // Load connections ONCE on mount. Empty deps so an unstable `api` ref can
  // never turn this into a re-render loop.
  useEffect(() => { loadConns(); }, []);   // eslint-disable-line react-hooks/exhaustive-deps
  // Regions the app can be pinned to (GET /v1/regions). Loaded once on mount.
  useEffect(() => { api.get('/v1/regions').then((r) => setRegions(r || [])).catch(() => {}); }, []);   // eslint-disable-line react-hooks/exhaustive-deps
  // Load repos when the picked connection changes. Deps = [connId] ONLY —
  // NOT [connId, api]: `api` can be a fresh object each render, which made the
  // `setRepos([])` branch fire every render → "Maximum update depth exceeded"
  // → the whole modal crashed and vanished (the "second screen disappears" bug).
  useEffect(() => {
    if (!connId) { setRepos([]); return; }
    let cancelled = false; setReposLoading(true);
    api.get(`/v1/apps/connections/${connId}/repos`)
      .then((r) => { if (!cancelled) setRepos(r?.repos || []); })
      .catch(() => { if (!cancelled) setRepos([]); })
      .finally(() => { if (!cancelled) setReposLoading(false); });
    return () => { cancelled = true; };
  }, [connId]);   // eslint-disable-line react-hooks/exhaustive-deps

  const addPat = async () => {
    if (!patInput.trim()) return;
    setConnBusy(true); setErr('');
    try {
      const r = await api.post('/v1/apps/connections', { token: patInput.trim() });
      setPatInput(''); setPatMode(false); await loadConns();
      if (r?.id) setConnId(r.id);
    } catch (e) { setErr(String(e?.body?.error || e?.message || e)); }
    finally { setConnBusy(false); }
  };
  const connectApp = async () => {
    try {
      const r = await api.get('/v1/apps/github/install');
      if (r?.url) {
        window.open(r.url, 'gh-connect', 'width=1020,height=720');
        const iv = setInterval(loadConns, 2000);            // popup finishes → connection appears
        setTimeout(() => clearInterval(iv), 60000);
      }
    } catch (e) { setErr(String(e?.body?.error || e?.message || e)); }
  };
  const cloneUrlOf = (r) => r.clone_url || ('https://github.com/' + r.full_name);

  const pickKind = (k) => { setKind(k); if (!portDirty) setPort(DEFAULT_PORT[k]); };
  const pickImage = (im) => { setImage(im.image); setImgCustom(false); if (!portDirty) setPort(im.port); };
  const filteredImages = POPULAR_IMAGES.filter((im) => {
    const q = imgSearch.trim().toLowerCase();
    return !q || (im.name + ' ' + im.image + ' ' + (im.category || '') + ' ' + (im.blurb || '')).toLowerCase().includes(q);
  });

  // Slug is DERIVED from the source (repo/image name) — never a required field.
  // The user can override it via the little "edit" affordance on step 2.
  const deriveSlug = () => {
    const base = kind === 'git' ? (repo || '').replace(/\.git$/, '').replace(/\/+$/, '').split('/').pop() || ''
             : kind === 'image' ? (image || '').split('/').pop().split(':')[0].split('@')[0]
             : 'app';
    return (base.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)) || 'app';
  };
  const effectiveSlug = slugEdited ? slug : deriveSlug();
  const sourceValid = kind === 'image' ? !!image.trim() : kind === 'source' ? !!ctxKey.trim() : !!repo.trim();
  const goConfig = () => { if (!sourceValid) return; if (!slugEdited) setSlug(deriveSlug()); setErr(''); setStep(2); };

  const submit = async (e) => {
    e?.preventDefault?.();
    if (step === 1) { goConfig(); return; }   // Enter on step 1 = continue, not deploy
    setBusy(true); setErr('');
    try {
      const source = kind === 'image'
        ? { kind: 'image', image: image.trim() }
        : kind === 'git'
          ? { kind: 'git', repo: repo.trim(), ...(connId ? { connection_id: connId } : {}), ...(gitRef.trim() ? { ref: gitRef.trim() } : {}), ...(subdir.trim() ? { subdir: subdir.trim() } : {}), ...(dockerfile.trim() ? { dockerfile: dockerfile.trim() } : {}), ...(!connId && token.trim() ? { token: token.trim() } : {}) }
          : { kind: 'source', context_s3_key: ctxKey.trim(), ...(dockerfile.trim() ? { dockerfile: dockerfile.trim() } : {}) };
      const body = {
        slug: effectiveSlug, name: name.trim() || undefined, source,
        port: Number(port), health_path: healthPath.trim() || '/',
        build_env: rowsToEnv(buildRows), runtime_env: rowsToEnv(runtimeRows),
        cpu: Number(cpu), ram_mb: Number(ram), disk_gb: Number(disk),
        ...(region ? { region } : {}),
      };
      const r = await api.post('/v1/apps', body);
      if (r?.id) onCreated?.(r);
    } catch (e) { setErr(String(e?.body?.error || e?.message || e)); }
    finally { setBusy(false); }
  };

  // Disclosure for an option group: a caret that turns, and aria-expanded for screen readers.
  const disclose = (open, set, label) => h('button', { type: 'button', onClick: () => set(!open), 'aria-expanded': open,
    className: 'inline-flex items-center gap-1.5 text-[13px] text-zinc-400 hover:text-zinc-100' },
    h(CaretRight, { size: 12, weight: 'bold', 'aria-hidden': true, className: 'transition-transform duration-150 ' + (open ? 'rotate-90' : '') }), label);
  const label = (htmlFor, text) => h('label', { htmlFor, className: 'label' }, text);

  const stepDot = (n, label) => h('div', { className: 'flex items-center gap-1.5' },
    h(Frame, { render: h('span'), className: 'w-5 h-5 flex items-center justify-center text-[11px] ' +
      (step === n ? 'bg-brand-500 text-white border-brand-500' : step > n ? 'text-brand-400' : 'text-zinc-600') }, n),
    h('span', { className: (step === n ? 'text-zinc-200' : 'text-zinc-500') + ' text-[12px]' }, label));

  return h(Drawer, {
    title: 'New app', width: '560px',
    onClose,
    // DISTINCT keys on the footer buttons are load-bearing: without them React
    // reconciles the step-1 "continue" and step-2 "deploy" buttons as the SAME
    // DOM node and just flips its type from "button" to "submit" mid-click — so a
    // valid "continue" click would advance to step 2 AND then fire the form submit
    // (creating + closing the modal). Keys force unmount/mount instead; the
    // e.preventDefault() on continue is a second guard against the same submit.
    footer: step === 1
      ? h(React.Fragment, null,
          h(Button, { key: 'cancel', type: 'button', onClick: onClose, variant: 'secondary' }, 'Cancel'),
          h(Button, { key: 'continue', type: 'button', onClick: (e) => { e.preventDefault(); goConfig(); }, disabled: !sourceValid, variant: 'accent' }, 'Continue'))
      : h(React.Fragment, null,
          h(Button, { key: 'back', type: 'button', onClick: () => setStep(1), disabled: busy, variant: 'ghost' }, h(ArrowLeft, { size: 14, 'aria-hidden': true }), 'Back'),
          h(Button, { key: 'deploy', type: 'submit', form: 'new-app-form', disabled: busy, variant: 'accent' }, h(RocketLaunch, { size: 16, 'aria-hidden': true }), h(BusyLabel, { busy, idle: 'Deploy', working: 'Deploying…' }))),
  },
    // stepper
    h('div', { className: 'flex items-center gap-2 mb-5' },
      stepDot(1, 'Source'),
      h('div', { className: 'h-px w-8 ' + (step > 1 ? 'bg-brand-500' : 'bg-zinc-800') }),
      stepDot(2, 'Configure')),

    h('form', { id: 'new-app-form', onSubmit: submit },
      // ── STEP 1 — source ──
      step === 1 && h('div', { className: 'space-y-4' },
        // Radio cards: one choice, arrow keys between them; the chosen one gets an outline in the text colour and a faint tint.
        h('div', { className: 'grid grid-cols-3 gap-2', role: 'radiogroup', 'aria-label': 'Source' },
          SOURCES.map((s) => h('button', {
            type: 'button', key: s.k, role: 'radio', 'aria-checked': kind === s.k, tabIndex: kind === s.k ? 0 : -1,
            onClick: () => pickKind(s.k),
            onKeyDown: (e) => {
              const i = SOURCES.findIndex((x) => x.k === kind), d = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
              if (!d) return; e.preventDefault(); const n = SOURCES[(i + d + SOURCES.length) % SOURCES.length].k; pickKind(n);
              requestAnimationFrame(() => e.currentTarget.parentElement?.querySelector(`[data-k="${n}"]`)?.focus());
            },
            'data-k': s.k,
            className: 'na-source text-left px-3 py-2.5 h-full flex flex-col items-start justify-start gap-1 border',
          },
            h('span', { className: 'flex items-center gap-2' },
              h('span', { className: 'na-source-mark inline-flex' }, s.logo ? MonoLogo(s.logo[0], 18) : Ico[s.icon]?.()),
              h('span', { className: 'text-[13px] font-medium' }, s.title)),
            h('span', { className: 'text-[12px] text-zinc-500 leading-snug' }, s.blurb),
          )),
        ),

        kind === 'git' && h('div', { className: 'space-y-3' },
          // Saved-account switcher — ONLY rendered when connections exist, so
          // there's never a pointless single-option dropdown.
          conns.length > 0 && h('div', { className: 'flex items-center gap-2' },
            h(PlatinumSelect, { 'aria-label': 'GitHub account', value: connId, onChange: (e) => { setConnId(e.target.value); setRepo(''); }, className: 'input flex-1' },
              h('option', { value: '' }, 'Public repository'),
              conns.map((c) => h('option', { key: c.id, value: c.id }, (c.account_login || c.name || 'connection') + (c.kind === 'pat' ? ' · token' : ' · app')))),
            h(Button, { type: 'button', onClick: ghApp?.configured ? connectApp : () => setPatMode(!patMode), variant: 'secondary', className: 'whitespace-nowrap' }, h(AddIcon), ghApp?.configured ? 'Connect account' : 'Add token')),

          // repo: picker when a connection is active, else a plain URL box
          connId
            ? (reposLoading
                ? h('div', { className: 'text-[12px] text-zinc-500 px-1' }, 'Loading repositories…')
                : h(PlatinumSelect, { 'aria-label': 'Repository', className: 'input w-full', value: repo, onChange: (e) => { setRepo(e.target.value); const r = repos.find((x) => cloneUrlOf(x) === e.target.value); if (r?.default_branch) setGitRef(r.default_branch); } },
                    h('option', { value: '' }, repos.length ? 'Select a repository' : 'No repositories on this account'),
                    repos.map((r) => h('option', { key: r.full_name, value: cloneUrlOf(r) }, r.full_name + (r.private ? ' · private' : '')))))
            : h('div', null,
                label('na-repo', 'Repository URL'),
                h(InputGroup, { id: 'na-repo', prefix: h(LinkIcon, { size: 16, 'aria-hidden': true }), value: repo, onChange: (e) => setRepo(e.target.value), placeholder: 'https://github.com/owner/repo', autoFocus: true, spellCheck: false, inputMode: 'url' }),
                h('div', { className: 'text-[12px] text-zinc-500 mt-1.5' }, 'Builds with the repository\'s Dockerfile, or detects the framework (Next, Node, Python, Go…).')),

          // branch + subdirectory are CORE choices (monorepos especially) — shown
          // inline, not buried. Branch blank = the repo's default branch.
          h('div', { className: 'grid grid-cols-2 gap-2' },
            h('div', null, label('na-ref', 'Branch'),
              h(Input, { id: 'na-ref', value: gitRef, onChange: (e) => setGitRef(e.target.value), placeholder: 'Default branch', spellCheck: false })),
            h('div', null, label('na-subdir', 'Subdirectory'),
              h(Input, { id: 'na-subdir', value: subdir, onChange: (e) => setSubdir(e.target.value), placeholder: 'apps/web', spellCheck: false }))),

          // inline PAT connect (when triggered + no App configured)
          patMode && !ghApp?.configured && h('div', { className: 'flex items-center gap-2' },
            h(Input, { 'aria-label': 'GitHub token (contents: read)', value: patInput, onChange: (e) => setPatInput(e.target.value), type: 'password', placeholder: 'github_pat_… or ghp_…', autoComplete: 'off', spellCheck: false, className: 'flex-1' }),
            h(Button, { type: 'button', onClick: addPat, disabled: connBusy || !patInput.trim(), variant: 'secondary', className: 'whitespace-nowrap' }, h(BusyLabel, { busy: connBusy, idle: 'Connect', working: 'Connecting…' }))),

          // affordances: private token · dockerfile path · connect (if none saved)
          h('div', { className: 'flex gap-4 items-center flex-wrap' },
            !connId && disclose(showToken, setShowToken, 'Private repo'),
            disclose(advSource, setAdvSource, 'Dockerfile path'),
            conns.length === 0 && h('button', { type: 'button', onClick: ghApp?.configured ? connectApp : () => setPatMode(!patMode), className: 'text-[13px] text-zinc-200 underline underline-offset-4 decoration-zinc-600 hover:decoration-zinc-200' }, ghApp?.configured ? 'Connect GitHub' : 'Connect an account')),
          showToken && !connId && h('div', null,
            label('na-token', 'Access token'),
            h(Input, { id: 'na-token', value: token, onChange: (e) => setToken(e.target.value), type: 'password', placeholder: 'github_pat_… or ghp_…', autoComplete: 'off', spellCheck: false }),
            h('div', { className: 'text-[12px] text-zinc-500 mt-1.5' }, 'Encrypted at rest, used only to clone. ',
              h('a', { href: 'https://github.com/settings/tokens?type=beta', target: '_blank', rel: 'noopener noreferrer', className: 'inline-flex items-center gap-1 text-zinc-200 underline underline-offset-4 decoration-zinc-600 hover:decoration-zinc-200' },
                'Create a token', h(ArrowSquareOut, { size: 12, 'aria-hidden': true }), h('span', { className: 'sr-only' }, '(opens GitHub)')))),
          advSource && h('div', null,
            label('na-dockerfile', 'Dockerfile path'),
            h(Input, { id: 'na-dockerfile', value: dockerfile, onChange: (e) => setDockerfile(e.target.value), placeholder: 'Dockerfile', spellCheck: false }),
            h('div', { className: 'text-[12px] text-zinc-500 mt-1.5' }, 'Relative to the subdirectory. Blank uses ./Dockerfile if present, else detects the framework.')),
        ),
        kind === 'image' && h('div', { className: 'space-y-3' },
          h(InputGroup, { 'aria-label': 'Search images', prefix: h(MagnifyingGlass, { size: 16, 'aria-hidden': true }), value: imgSearch, onChange: (e) => setImgSearch(e.target.value), placeholder: 'Search images' }),
          // Custom + popular catalog cards (brand logos via Simple Icons CDN)
          h('div', { className: 'grid grid-cols-2 gap-2 max-h-[300px] overflow-y-auto pr-0.5' },
            h('button', { type: 'button', 'aria-pressed': imgCustom, onClick: () => { setImgCustom(true); setImage(''); },
              className: 'na-source text-left px-3 py-2.5 border' },
              h('div', { className: 'flex items-center gap-2' }, h('span', { className: 'text-zinc-400' }, Ico.box?.()), h('span', { className: 'text-[13px] font-medium text-zinc-200' }, 'Custom')),
              h('div', { className: 'text-[11px] text-zinc-500 mt-0.5' }, 'Any registry image')),
            filteredImages.map((im) => h('button', { key: im.key, type: 'button', 'aria-pressed': !imgCustom && image === im.image, onClick: () => pickImage(im),
              className: 'na-source text-left px-3 py-2.5 border' },
              h('div', { className: 'flex items-center gap-2 min-w-0' }, Logo(im.iconSlug, im.hex, 18), h('span', { className: 'text-[13px] font-medium text-zinc-200 truncate' }, im.name)),
              h('div', { className: 'text-[11px] text-zinc-500 mt-0.5 font-mono truncate' }, im.image.split(':')[1] || im.blurb))),
            filteredImages.length === 0 && !imgCustom && h('div', { className: 'col-span-2 text-[12px] text-zinc-500 px-1 py-2' }, 'No match. Pick Custom to paste any image.'),
          ),
          // the image field: editable when Custom, or shows/tunes the picked tag
          (imgCustom || image) && h('div', null,
            label('na-image', 'Image'),
            h(Input, { id: 'na-image', value: image, onChange: (e) => { setImage(e.target.value); setImgCustom(true); }, placeholder: 'docker.io/library/nginx:1.27.3', autoFocus: imgCustom, spellCheck: false }),
            h('div', { className: 'text-[12px] text-zinc-500 mt-1.5' }, imgCustom ? 'Pin a version (:1.2.3 or @sha256:…). Floating tags are rejected.' : 'Edit the tag to pick another version.')),
        ),
        kind === 'source' && h('div', { className: 'space-y-2' },
          label('na-ctx', 'Context key'),
          h(Input, { id: 'na-ctx', value: ctxKey, onChange: (e) => setCtxKey(e.target.value), placeholder: 'build-contexts/<key>.tar.gz', autoFocus: true, spellCheck: false }),
          h('div', { className: 'text-[12px] text-zinc-500' }, 'Upload a build context tarball first, then paste its key.'),
          h('div', { className: 'pt-1' }, label('na-ctx-dockerfile', 'Dockerfile path (optional)'),
            h(Input, { id: 'na-ctx-dockerfile', value: dockerfile, onChange: (e) => setDockerfile(e.target.value), placeholder: 'Dockerfile', spellCheck: false }))),
      ),

      // ── STEP 2 — configure ──
      step === 2 && h('div', { className: 'space-y-4' },
        // auto-derived URL, editable
        h(Frame, { className: 'px-3 py-2.5 flex items-center gap-3' },
          h('span', { className: 'text-[12px] text-zinc-500' }, 'URL'),
          editSlug
            ? h(Input, { 'aria-label': 'App URL name', value: slug, onChange: (e) => { setSlug(e.target.value); setSlugEdited(true); }, placeholder: 'my-app', pattern: '[a-z0-9][a-z0-9-]*', autoFocus: true, className: 'flex-1' })
            : h('span', { className: 'font-mono text-[13px] flex-1 truncate' }, h('span', { className: 'text-brand-300' }, effectiveSlug), h('span', { className: 'text-zinc-600' }, '.apps.…')),
          h(Button, { type: 'button', variant: 'ghost', size: 'sm', onClick: () => { if (!editSlug && !slugEdited) setSlug(effectiveSlug); setEditSlug(!editSlug); } }, editSlug ? 'Done' : 'Edit')),

        // Resources — VISIBLE so you actually choose specs before deploying.
        h('div', { className: 'grid grid-cols-4 gap-3' },
          h('div', null, label('na-port', 'Port'),
            h(NumberField, { id: 'na-port', min: 1, max: 65535, value: port, onChange: (e) => { setPort(e.target.value); setPortDirty(true); } })),
          h('div', null, label('na-cpu', 'CPU'),
            h(NumberField, { id: 'na-cpu', min: 1, max: 16, value: cpu, onChange: (e) => setCpu(e.target.value) })),
          h('div', null, label('na-ram', 'RAM (MiB)'),
            h(NumberField, { id: 'na-ram', min: 128, max: 32768, step: 128, value: ram, onChange: (e) => setRam(e.target.value) })),
          h('div', null, label('na-disk', 'Disk (GiB)'),
            h(NumberField, { id: 'na-disk', min: 1, max: 100, value: disk, onChange: (e) => setDisk(e.target.value) }))),
        h('div', { className: 'text-[12px] text-zinc-500 -mt-1.5' }, 'The app listens on this port. It is also set as $PORT.'),

        h('div', null, label('na-region', 'Region'),
          h(PlatinumSelect, { id: 'na-region', value: region, onChange: (e) => setRegion(e.target.value), className: 'input w-full' },
            h('option', { value: '' }, 'Any region'),
            regions.map((r) => h('option', { key: r.region, value: r.region }, r.label || r.region)))),

        h('div', null, label('na-name', 'Name (optional)'),
          h(Input, { id: 'na-name', value: name, onChange: (e) => setName(e.target.value), placeholder: effectiveSlug })),

        h(Frame, { className: 'px-3 py-3' },
          h('div', { className: 'label mb-2' }, 'Environment variables'),
          h(EnvEditor, { ui, rows: runtimeRows, onChange: setRuntimeRows, kind: 'runtime' })),

        disclose(advConfig, setAdvConfig, 'Health check and build variables'),
        advConfig && h('div', { className: 'space-y-3' },
          h('div', null, label('na-health', 'Health path'),
            h(Input, { id: 'na-health', value: healthPath, onChange: (e) => setHealthPath(e.target.value), placeholder: '/', spellCheck: false }),
            h('div', { className: 'text-[12px] text-zinc-500 mt-1.5' }, 'Must answer once the app is up. The release goes live after it does.')),
          h(Frame, { className: 'px-3 py-3' },
            h('div', { className: 'label mb-2' }, 'Build variables'),
            h(EnvEditor, { ui, rows: buildRows, onChange: setBuildRows, kind: 'build' }))),
      ),

      h(InlineError, { msg: err, busy: busy || connBusy, alert: true, className: 'mt-3' }),
    ),
  );
}

// ── app detail modal — releases, env, deploy/rollback/stop/start, logs ──────
function AppDetailModal({ api, ui, appId, onClose, onChanged, initialView }) {
  const { Drawer, confirm, toast, fmtDate } = ui;
  const [app, setApp]   = useState(null);
  const [err, setErr]   = useState('');
  const [tick, setTick] = useState(0);
  const [busy, setBusy] = useState('');
  const [view, setView] = useState(initialView || 'releases');   // releases | env | logs | build | hook
  const [logs, setLogs] = useState('');
  const [logsFollow, setLogsFollow] = useState(true);   // live-tail the runtime console
  const logsRef = React.useRef(null);
  const [buildLog, setBuildLog] = useState(null);  // {seq, text} for the build-log view

  const reload = useCallback(() => setTick((x) => x + 1), []);
  // Silent runtime-log fetch (no spinner) for the live tail.
  const refreshLogs = useCallback(async () => {
    try { const r = await api.get(`/v1/apps/${appId}/logs?lines=500`); setLogs(r?.logs || '(no output)'); } catch { /* transient */ }
  }, [api, appId]);
  // Live-tail: fetch on entering the Logs view + poll every 4s while following.
  useEffect(() => {
    if (view !== 'logs') return;
    refreshLogs();
    if (!logsFollow) return;
    const iv = setInterval(refreshLogs, 4000);
    return () => clearInterval(iv);
  }, [view, logsFollow, refreshLogs]);
  // Auto-scroll to the bottom as new output arrives (only while following).
  useEffect(() => { if (logsFollow && logsRef.current) logsRef.current.scrollTop = logsRef.current.scrollHeight; }, [logs, logsFollow]);
  useEffect(() => {
    let cancelled = false;
    api.get(`/v1/apps/${appId}`).then((r) => { if (!cancelled) { setApp(r); setErr(''); } })
      .catch((e) => !cancelled && setErr(String(e?.message || e)));
    return () => { cancelled = true; };
  }, [api, appId, tick]);

  // Poll while mid-rollout.
  useEffect(() => {
    if (!app || app.state !== 'deploying') return;
    const id = setInterval(reload, 4000);
    return () => clearInterval(id);
  }, [app]);

  const run = async (label, fn) => {
    setBusy(label); setErr('');
    try { await fn(); reload(); onChanged?.(); }
    catch (e) { if (!e?.silent) setErr(String(e?.body?.error || e?.message || e)); }
    finally { setBusy(''); }
  };
  const deploy   = () => run('deploy',   () => api.post(`/v1/apps/${appId}/deploy`).then(() => toast.info('deploy queued')));
  const stop     = () => run('stop',     () => api.post(`/v1/apps/${appId}/stop`));
  const start    = () => run('start',    () => api.post(`/v1/apps/${appId}/start`));
  const restart  = () => run('restart',  () => api.post(`/v1/apps/${appId}/restart`));
  const rollback = (seq) => run('rollback', async () => {
    if (!await confirm({ title: `Roll back to release #${seq}?`, body: 'Boots that release’s retained image + env and flips the URL to it.', confirmLabel: 'Roll back' })) throw { silent: true };
    await api.post(`/v1/apps/${appId}/rollback`, { to_release: seq });
    toast.info(`rolling back to #${seq}`);
  });
  // Build output for a specific release (clone/nixpacks/podman/rootfs), Vercel-style.
  const showBuildLog = (d) => run('build:' + d.id, async () => {
    const r = await api.get(`/v1/apps/${appId}/deployments/${d.id}`);
    setBuildLog({ seq: d.seq, text: r?.build_logs || '(no build output captured)' });
    setView('build');
  });

  const deployments = app?.deployments || [];
  const wh = app?.git_webhook;
  const whUrl = wh && typeof window !== 'undefined' ? window.location.origin + wh.path : (wh ? wh.path : '');
  // Opened straight to the build log (e.g. clicking logs on a FAILED app) → load
  // the latest release's build output automatically so the reason is right there.
  useEffect(() => {
    if (view === 'build' && !buildLog && deployments.length) showBuildLog(deployments[0]);
  }, [view, deployments.length]);   // eslint-disable-line

  // The actions this state allows: a running app restarts or stops, a stopped one starts, anything redeploys.
  const st = app?.state;
  const live = st === 'running' || st === 'degraded';
  const act = (key, label, Icon, onClick, opts = {}) => h(Button, {
    key, variant: opts.variant || 'secondary', disabled: !!busy || opts.disabled, onClick,
  }, h(Icon, { size: 16, weight: 'regular', 'aria-hidden': true }), h(BusyLabel, { busy: busy === key, idle: label, working: opts.working || label + '…' }));
  const actions = !app ? [] : [
    live && act('restart', 'Restart', ArrowClockwise, restart, { working: 'Restarting…' }),
    live && act('stop', 'Stop', Stop, stop, { working: 'Stopping…' }),
    st === 'stopped' && act('start', 'Start', Play, start, { working: 'Starting…' }),
    act('deploy', app.currentDeploymentId ? 'Redeploy' : 'Deploy', RocketLaunch, deploy,
      { working: 'Queuing…', disabled: st === 'deploying', variant: app.currentDeploymentId ? 'secondary' : 'accent' }),
  ].filter(Boolean);
  const host = app?.url ? app.url.replace(/^https?:\/\//, '').replace(/\/$/, '') : '';
  const sections = [
    { key: 'releases', label: 'Releases' }, { key: 'env', label: 'Environment' }, { key: 'logs', label: 'Logs' },
    ...(wh ? [{ key: 'hook', label: 'Deploy hook' }] : []),
  ];

  return h(Drawer, {
    title: app ? app.slug : 'App',
    subtitle: app?.name || '',
    onClose, width: '760px',
  },
    !app
      ? h('div', { className: 'text-zinc-500 text-[13px] py-6 text-center' }, err || 'loading…')
      : h(React.Fragment, null,
          // State, the URL (it leaves the dashboard), then what this state allows.
          h('div', { className: 'flex flex-wrap items-center gap-x-3 gap-y-2 mb-4' },
            h(ToneBadge, { cls: stateTone(app.state) }, app.state),
            host && h('a', { href: app.url, target: '_blank', rel: 'noopener noreferrer',
              className: 'inline-flex items-center gap-1 text-[13px] font-mono text-zinc-300 hover:text-zinc-100 hover:underline underline-offset-4 min-w-0' },
              h('span', { className: 'truncate' }, host), h(ArrowSquareOut, { size: 14, 'aria-hidden': true, className: 'shrink-0' }),
              h('span', { className: 'sr-only' }, '(opens in a new tab)')),
            h('div', { className: 'flex-1' }),
            h('div', { className: 'flex flex-wrap items-center gap-2' }, actions),
          ),
          h(InlineError, { msg: err, busy: !!busy, alert: true, className: 'mb-3' }),

          // One control for the sections; the build log belongs to Releases.
          h('div', { className: 'mb-4' },
            h(ui.Segmented, { ariaLabel: 'App sections', tall: true, options: sections,
              value: view === 'build' ? 'releases' : view, onChange: setView })),

          view === 'releases' && h(Frame, { className: 'overflow-x-auto' },
            h('table', { className: 'w-full data-table' },
              h('thead', { className: 'bg-zinc-950 text-zinc-500' },
                h('tr', null, h('th', null, '#'), h('th', null, 'status'), h('th', null, 'source'), h('th', null, 'created'), h('th', { className: 'text-right' }, 'actions'))),
              h('tbody', { className: 'divide-y divide-zinc-900' },
                deployments.length === 0
                  ? h('tr', null, h('td', { colSpan: 5, className: 'py-6 text-center text-zinc-500' }, 'No releases yet. Deploy to create the first one.'))
                  : deployments.map((d) => h('tr', { key: d.id },
                      h('td', { className: 'text-zinc-200 tabular-nums' }, '#' + d.seq),
                      h('td', null, h(ToneBadge, { cls: dplTone(d.status) }, d.status)),
                      h('td', { className: 'text-zinc-400 text-[12px] font-mono truncate', style: { maxWidth: 260 } },
                        sourceLabel(d.source)),
                      h('td', { className: 'text-zinc-500 text-[12px] whitespace-nowrap' }, fmtDate(d.createdAt || d.created_at)),
                      h('td', { className: 'text-right whitespace-nowrap' },
                        h(Button, { variant: 'ghost', size: 'sm', className: 'mr-1', disabled: !!busy, onClick: () => showBuildLog(d) },
                          busy === 'build:' + d.id ? 'Opening…' : 'Build log'),
                        d.templateId && d.status === 'superseded' && h(Button, {
                          variant: 'secondary', size: 'sm', disabled: !!busy, onClick: () => rollback(d.seq),
                        }, 'Roll back'),
                        d.errorMessage && h('span', { className: 'text-[11px] text-red-400 ml-1', title: d.errorMessage }, 'error'),
                      ),
                    )),
              ),
            ),
          ),

          // build log for a selected release
          view === 'build' && h('div', null,
            h('div', { className: 'flex items-center gap-2 mb-2' },
              h(Button, { variant: 'ghost', size: 'sm', onClick: () => setView('releases') }, h(ArrowLeft, { size: 14, 'aria-hidden': true }), 'Releases'),
              h('span', { className: 'text-[13px] text-zinc-300' }, buildLog ? `Build log, release #${buildLog.seq}` : 'Build log')),
            h(Frame, { render: h('pre'), className: 'app-console text-[12px] text-zinc-300 font-mono whitespace-pre-wrap break-words overflow-y-auto bg-black px-3 py-2' },
              (buildLog && buildLog.text) || 'Loading the build output…'),
          ),

          // deploy hook — GitHub push-to-deploy setup (git apps only)
          view === 'hook' && wh && h('div', { className: 'space-y-3' },
            h('div', { className: 'text-[13px] text-zinc-400' },
              'Add this webhook to your GitHub repo (Settings → Webhooks → Add webhook) to auto-deploy on every push.'),
            h(Frame, { className: 'px-3 py-3 space-y-3' },
              h('div', null, h('div', { className: 'label mb-1' }, 'Payload URL'),
                h('div', { className: 'flex items-center gap-2' },
                  h('code', { className: 'text-[12px] text-brand-300 font-mono break-all flex-1' }, whUrl),
                  h(Button, { variant: 'ghost', size: 'sm', icon: true, title: 'Copy payload URL', 'aria-label': 'Copy payload URL', onClick: () => { navigator.clipboard?.writeText(whUrl); toast.info('Copied'); } }, h(CopySimple, { size: 14, 'aria-hidden': true })))),
              h('div', null, h('div', { className: 'label mb-1' }, 'Secret'),
                h('div', { className: 'flex items-center gap-2' },
                  h('code', { className: 'text-[12px] text-zinc-300 font-mono break-all flex-1' }, wh.secret),
                  h(Button, { variant: 'ghost', size: 'sm', icon: true, title: 'Copy secret', 'aria-label': 'Copy secret', onClick: () => { navigator.clipboard?.writeText(wh.secret); toast.info('Copied'); } }, h(CopySimple, { size: 14, 'aria-hidden': true })))),
              h('div', { className: 'text-[11px] text-zinc-600' }, 'Content type application/json, the push event only. A push to the tracked branch redeploys blue-green, so the URL never drops.'),
            ),
          ),

          view === 'env' && h(EditEnvSection, { api, ui, app, onSaved: () => { reload(); onChanged?.(); } }),

          view === 'logs' && h('div', null,
            h('div', { className: 'flex items-center gap-3 mb-2' },
              // Follow state, as the console does it: a square that pulses while new lines stream in.
              h('span', { className: 'flex items-center gap-2 text-[12px] ' + (logsFollow ? 'text-zinc-200' : 'text-zinc-500'), role: 'status' },
                h('span', { className: 'w-1.5 h-1.5 ' + (logsFollow ? 'bg-emerald-500 animate-pulse' : 'bg-zinc-500'), 'aria-hidden': true }),
                logsFollow ? 'Following' : 'Paused'),
              h('span', { className: 'text-[12px] text-zinc-500 tabular-nums' }, `${logs ? logs.split('\n').length : 0} lines`),
              h('div', { className: 'flex-1' }),
              h(Button, { variant: 'secondary', size: 'sm', onClick: () => setLogsFollow((f) => !f) },
                logsFollow ? h(Pause, { size: 14, 'aria-hidden': true }) : h(Play, { size: 14, 'aria-hidden': true }), logsFollow ? 'Pause' : 'Follow'),
              h(Button, { variant: 'ghost', size: 'sm', icon: true, title: 'Refresh', 'aria-label': 'Refresh', onClick: refreshLogs },
                h(ArrowClockwise, { size: 14, 'aria-hidden': true }))),
            h(Frame, { ref: logsRef, render: h('pre'), className: 'app-console text-[12px] leading-[20px] text-zinc-300 font-mono whitespace-pre-wrap break-words overflow-y-auto bg-black px-3 py-2' },
              logs || (st === 'stopped' || st === 'failed' ? 'The app is not running, so there is no output. Start it or redeploy to see logs.' : 'Waiting for output…')),
          ),
        ),
  );
}

// ── environment editor section (inside the detail modal) ────────────────────
// PATCHing env triggers a redeploy server-side (v1: a running VM's boot env is
// immutable). We surface that so the change isn't a surprise.
function EditEnvSection({ api, ui, app, onSaved }) {
  const [buildRows, setBuildRows]   = useState(() => Object.entries(app.buildEnv || app.build_env || {}).map(([key, value]) => ({ key, value: String(value), secret: false, sealed: false, touched: true })));
  const [runtimeRows, setRuntimeRows] = useState(() => envToRows(app.runtime_env));
  const [busy, setBusy] = useState(false);
  const [err, setErr]   = useState('');
  const [msg, setMsg]   = useState('');

  const save = async () => {
    setBusy(true); setErr(''); setMsg('');
    try {
      const r = await api.patch(`/v1/apps/${app.id}`, {
        build_env: rowsToEnv(buildRows),
        runtime_env: rowsToEnv(runtimeRows),
      });
      setMsg(r?.redeploy_queued ? 'saved — redeploy queued (env applies on the next release)' : 'saved');
      onSaved?.();
    } catch (e) { setErr(String(e?.body?.error || e?.message || e)); }
    finally { setBusy(false); }
  };

  return h('div', { className: 'space-y-4' },
    h(Frame, { className: 'px-3 py-3' },
      h('div', { className: 'label mb-2' }, 'build variables'),
      h(EnvEditor, { ui, rows: buildRows, onChange: setBuildRows, kind: 'build' })),
    h(Frame, { className: 'px-3 py-3' },
      h('div', { className: 'label mb-2' }, 'environment variables (secrets encrypted, write-only)'),
      h(EnvEditor, { ui, rows: runtimeRows, onChange: setRuntimeRows, kind: 'runtime' }),
      hasSealedUntouched(runtimeRows) && h('div', { className: 'text-[11px] text-zinc-600 mt-2' }, 'existing secrets are kept unless you enter a new value.')),
    h('div', { className: 'flex items-center gap-3' },
      h(Button, { type: 'button', variant: 'accent', disabled: busy, onClick: save }, h(BusyLabel, { busy, idle: 'Save and redeploy', working: 'Saving…' })),
      msg && h('span', { className: 'text-[12px] text-brand-400' }, msg),
    ),
    h(InlineError, { msg: err, busy, alert: true, className: '' }),
  );
}
