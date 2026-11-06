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
// the entire frontend footprint. The tab only renders when
// me.features.appsEnabled is true (fed by the same flags.apps_enabled backend
// flag), so it hides fleet-wide when apps are disabled. Delete this file + the
// three wiring lines and the feature is gone from the UI with zero residue.
//
// It imports NOTHING app-specific from page.tsx beyond generic UI primitives
// (Modal, Ico, badges, confirm/toast, fmtDate) passed in via the `ui` prop, so
// the core dashboard never depends on this module.

import React, { useEffect, useState, useMemo, useCallback } from 'react';
import { deployPollMs, deployStalled } from './app-deploy-poll';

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
  return h('div', { className: 'space-y-2' },
    rows.length === 0 && h('div', { className: 'text-[12px] text-zinc-600' }, 'none — add a variable below.'),
    rows.map((r, i) => h('div', { key: i, className: 'flex items-center gap-2' },
      h('input', {
        value: r.key, onChange: (e) => set(i, { key: e.target.value.trim() }),
        placeholder: 'KEY', spellCheck: false,
        className: 'input font-mono flex-1', style: { minWidth: 0 },
      }),
      h('input', {
        value: r.value,
        type: r.secret && !r.reveal ? 'password' : 'text',
        onChange: (e) => set(i, { value: e.target.value, touched: true }),
        placeholder: r.sealed && !r.touched ? '•••• (set — leave blank to keep)' : 'value',
        spellCheck: false, autoComplete: 'off',
        className: 'input font-mono flex-[2]', style: { minWidth: 0 },
      }),
      // BUILD variables are never secret at rest; only ENVIRONMENT vars get the
      // secret toggle (matches the backend: build_env is plain, runtime_env may
      // be encrypted).
      kind === 'runtime' && h('button', {
        type: 'button', title: r.secret ? 'secret (encrypted at rest, write-only)' : 'mark as secret',
        onClick: () => set(i, { secret: !r.secret }),
        className: 'icon-btn' + (r.secret ? ' text-brand-400' : ' text-zinc-600'),
      }, ui.Ico[r.secret ? 'eyeOff' : 'eye']?.()),
      h('button', {
        type: 'button', title: 'remove', onClick: () => rm(i),
        className: 'icon-btn danger',
      }, ui.Ico.trash?.()),
    )),
    h('button', { type: 'button', onClick: add, className: 'btn-secondary text-[12px]' }, '+ add variable'),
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
    if (!r.key) continue;
    if (r.secret && r.sealed && !r.touched) continue;   // keep the stored secret
    out[r.key] = { value: r.value, ...(r.secret ? { secret: true } : {}) };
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

// A deploy that outlived any rollout (app-deploy-poll.ts) reads as stalled, not in flight.
const stateBadge = (a) => deployStalled(a)
  ? h('span', { className: 'badge b-err', title: 'this deploy has not finished in 20 minutes; it may have been interrupted. Redeploy to retry.' }, 'deploying · stalled')
  : h('span', { className: 'badge ' + stateTone(a.state) }, a.state);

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

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api.get('/v1/apps').then((r) => {
      if (cancelled) return;
      setRows(Array.isArray(r) ? r : []);
      setErr('');
    }).catch((e) => !cancelled && setErr(String(e?.message || e)))
      .finally(() => !cancelled && setLoading(false));
    return () => { cancelled = true; };
  }, [api, tick]);

  // Poll while any app is mid-rollout so state/url settle without a manual refresh;
  // slowly once only stalled deploys remain (app-deploy-poll.ts).
  useEffect(() => {
    const ms = deployPollMs(rows);
    if (!ms) return;
    const id = setInterval(() => setTick((x) => x + 1), ms);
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

  return h(React.Fragment, null,
    h('div', { className: 'flex items-center gap-2 mb-4' },
      h('div', { className: 'text-[13px] text-zinc-500 flex-1 min-w-0 truncate' },
        'Long-running services on a stable URL — build → deploy → health → live, blue-green.'),
      h('button', { onClick: () => setShowNew(true), className: 'btn-primary whitespace-nowrap' }, '+ new app'),
    ),
    err && h('div', { className: 'frame border-red-900/60 bg-red-950/20 text-red-300 text-[13px] px-3 py-2 mb-4' }, err),

    h('div', { className: 'frame overflow-x-auto' },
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
            : rows.length === 0
              ? h('tr', null, h('td', { colSpan: 7, className: 'py-10 text-center text-zinc-500' },
                  h('div', null,
                    h('div', { className: 'text-zinc-400 mb-1' }, 'No apps yet.'),
                    h('div', { className: 'text-[12px] text-zinc-600' }, 'deploy a Docker image behind a stable URL'))))
              : rows.map((a) => {
                const src = sourceLabel(a.source);
                return h('tr', { key: a.id, className: 'cursor-pointer hover:bg-zinc-950/40', onClick: () => setOpenId(a.id) },
                  h('td', { className: 'text-zinc-200' },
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
                    a.currentDeploymentId ? h('span', { className: 'badge b-run' }, 'live') : h('span', { className: 'text-zinc-600' }, 'no release')),
                  h('td', null, stateBadge(a)),
                  h('td', { className: 'text-zinc-500 text-[13px] whitespace-nowrap' }, fmtDate(a.createdAt || a.created_at)),
                  h('td', { className: 'text-right whitespace-nowrap', onClick: (e) => e.stopPropagation() },
                    h('button', { className: 'icon-btn', title: a.state === 'failed' ? 'build logs (why it failed)' : 'logs',
                      onClick: () => { setOpenView(a.state === 'running' ? 'logs' : a.state === 'failed' ? 'build' : 'releases'); setOpenId(a.id); } }, Ico.scroll?.()),
                    h('button', { className: 'icon-btn', title: 'deploy / redeploy',
                      onClick: () => api.post(`/v1/apps/${a.id}/deploy`).then(() => { toast.info('deploy queued'); setTick((x) => x + 1); }).catch(() => {}) }, Ico.refresh?.()),
                    h('button', { className: 'icon-btn danger', title: 'delete app', onClick: () => del(a) }, Ico.trash?.()),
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
  { k: 'git',    title: 'GitHub repo',    blurb: 'Clone & build — Dockerfile or framework auto-detect', logo: ['github', 'ffffff'] },
  { k: 'image',  title: 'Docker image',   blurb: 'Deploy a container image — popular or custom',         logo: ['docker', '2496ED'] },
  { k: 'source', title: 'Build context',  blurb: 'Build an uploaded Dockerfile context',                 icon: 'layers' },
];
// Sensible default port per source: git/nixpacks apps usually listen on 3000
// (Node/Next), a bare image is more often 8080. Health path stays "/".
const DEFAULT_PORT = { git: 3000, image: 8080, source: 8080 };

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

  // ▸/▾ disclosure toggle for collapsed option groups.
  const disclose = (open, set, label) => h('button', { type: 'button', onClick: () => set(!open),
    className: 'text-[12px] text-zinc-500 hover:text-zinc-300' }, (open ? '▾ ' : '▸ ') + label);

  const stepDot = (n, label) => h('div', { className: 'flex items-center gap-1.5' },
    h('span', { className: 'w-5 h-5 flex items-center justify-center text-[11px] frame ' +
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
          h('button', { key: 'cancel', type: 'button', onClick: onClose, className: 'btn-secondary' }, 'cancel'),
          h('button', { key: 'continue', type: 'button', onClick: (e) => { e.preventDefault(); goConfig(); }, disabled: !sourceValid, className: 'btn-primary' }, 'continue →'))
      : h(React.Fragment, null,
          h('button', { key: 'back', type: 'button', onClick: () => setStep(1), disabled: busy, className: 'btn-secondary' }, '← back'),
          h('button', { key: 'deploy', type: 'submit', form: 'new-app-form', disabled: busy, className: 'btn-primary' }, busy ? 'deploying…' : 'deploy')),
  },
    // stepper
    h('div', { className: 'flex items-center gap-2 mb-5' },
      stepDot(1, 'Source'),
      h('div', { className: 'h-px w-8 ' + (step > 1 ? 'bg-brand-500' : 'bg-zinc-800') }),
      stepDot(2, 'Configure')),

    h('form', { id: 'new-app-form', onSubmit: submit },
      // ── STEP 1 — source ──
      step === 1 && h('div', { className: 'space-y-4' },
        h('div', { className: 'grid grid-cols-3 gap-2' },
          SOURCES.map((s) => h('button', {
            key: s.k, type: 'button', onClick: () => pickKind(s.k),
            className: 'frame text-left px-3 py-2.5 transition-colors ' +
              (kind === s.k ? 'border-brand-500 bg-brand-500/10' : 'hover:border-zinc-700'),
          },
            h('div', { className: 'flex items-center gap-2 mb-1' },
              h('span', { className: (kind === s.k ? 'text-brand-400' : 'text-zinc-400') + ' opacity-90' }, s.logo ? Logo(s.logo[0], kind === s.k ? s.logo[1] : '9ca3af', 18) : Ico[s.icon]?.()),
              h('span', { className: 'text-[13px] font-medium ' + (kind === s.k ? 'text-brand-300' : 'text-zinc-200') }, s.title)),
            h('div', { className: 'text-[11px] text-zinc-500 leading-snug' }, s.blurb),
          )),
        ),

        kind === 'git' && h('div', { className: 'space-y-3' },
          // Saved-account switcher — ONLY rendered when connections exist, so
          // there's never a pointless single-option dropdown.
          conns.length > 0 && h('div', { className: 'flex items-center gap-2' },
            h('select', { value: connId, onChange: (e) => { setConnId(e.target.value); setRepo(''); }, className: 'input flex-1' },
              h('option', { value: '' }, 'Public repo (paste URL)'),
              conns.map((c) => h('option', { key: c.id, value: c.id }, (c.account_login || c.name || 'connection') + (c.kind === 'pat' ? ' · token' : ' · app')))),
            h('button', { type: 'button', onClick: ghApp?.configured ? connectApp : () => setPatMode(!patMode), className: 'btn-secondary text-[12px] whitespace-nowrap' }, ghApp?.configured ? '+ account' : '+ token')),

          // repo: picker when a connection is active, else a plain URL box
          connId
            ? (reposLoading
                ? h('div', { className: 'text-[12px] text-zinc-500 px-1' }, 'loading repositories…')
                : h('select', { value: repo, onChange: (e) => { setRepo(e.target.value); const r = repos.find((x) => cloneUrlOf(x) === e.target.value); if (r?.default_branch) setGitRef(r.default_branch); }, className: 'input font-mono' },
                    h('option', { value: '' }, repos.length ? 'select a repository…' : 'no repositories for this connection'),
                    repos.map((r) => h('option', { key: r.full_name, value: cloneUrlOf(r) }, r.full_name + (r.private ? ' · private' : '')))))
            : h('div', null,
                h('input', { value: repo, onChange: (e) => setRepo(e.target.value), placeholder: 'https://github.com/owner/repo', autoFocus: true, className: 'input font-mono' }),
                h('div', { className: 'text-[11px] text-zinc-600 mt-1' }, 'A Dockerfile is used if present; otherwise the framework is auto-detected — Next, Node, Python, Go…')),

          // branch + subdirectory are CORE choices (monorepos especially) — shown
          // inline, not buried. Branch blank = the repo's default branch.
          h('div', { className: 'grid grid-cols-2 gap-2' },
            h('div', null, h('div', { className: 'label' }, 'branch'),
              h('input', { value: gitRef, onChange: (e) => setGitRef(e.target.value), placeholder: 'main (default)', className: 'input font-mono' })),
            h('div', null, h('div', { className: 'label' }, 'subdirectory'),
              h('input', { value: subdir, onChange: (e) => setSubdir(e.target.value), placeholder: 'repo root (monorepo? e.g. apps/web)', className: 'input font-mono' }))),

          // inline PAT connect (when triggered + no App configured)
          patMode && !ghApp?.configured && h('div', { className: 'flex items-center gap-2' },
            h('input', { value: patInput, onChange: (e) => setPatInput(e.target.value), type: 'password', placeholder: 'github_pat_… / ghp_… (contents: read)', autoComplete: 'off', spellCheck: false, className: 'input font-mono flex-1' }),
            h('button', { type: 'button', onClick: addPat, disabled: connBusy || !patInput.trim(), className: 'btn-primary text-[12px] whitespace-nowrap' }, connBusy ? '…' : 'connect')),

          // affordances: private token · dockerfile path · connect (if none saved)
          h('div', { className: 'flex gap-4 items-center flex-wrap' },
            !connId && disclose(showToken, setShowToken, 'Private repo'),
            disclose(advSource, setAdvSource, 'Dockerfile path'),
            conns.length === 0 && h('button', { type: 'button', onClick: ghApp?.configured ? connectApp : () => setPatMode(!patMode), className: 'text-[12px] text-brand-400 hover:underline' }, ghApp?.configured ? 'Connect GitHub →' : 'Connect an account →')),
          showToken && !connId && h('div', null,
            h('input', { value: token, onChange: (e) => setToken(e.target.value), type: 'password', placeholder: 'access token (ghp_… / fine-grained)', autoComplete: 'off', spellCheck: false, className: 'input font-mono' }),
            h('div', { className: 'text-[11px] text-zinc-600 mt-1' }, 'Encrypted at rest, used only to clone. ',
              h('a', { href: 'https://github.com/settings/tokens?type=beta', target: '_blank', rel: 'noopener noreferrer', className: 'text-brand-400 hover:underline' }, 'Create one →'))),
          advSource && h('div', null,
            h('input', { value: dockerfile, onChange: (e) => setDockerfile(e.target.value), placeholder: 'Dockerfile (relative to the subdirectory)', className: 'input font-mono' }),
            h('div', { className: 'text-[11px] text-zinc-600 mt-1' }, 'Blank = ./Dockerfile if present, else the framework is auto-detected (nixpacks).')),
        ),
        kind === 'image' && h('div', { className: 'space-y-3' },
          h('input', { value: imgSearch, onChange: (e) => setImgSearch(e.target.value), placeholder: 'Search images — nginx, grafana, gitea…', className: 'input' }),
          // Custom + popular catalog cards (brand logos via Simple Icons CDN)
          h('div', { className: 'grid grid-cols-3 gap-2 max-h-[300px] overflow-y-auto pr-0.5' },
            h('button', { type: 'button', onClick: () => { setImgCustom(true); setImage(''); },
              className: 'frame text-left px-3 py-2.5 transition-colors ' + (imgCustom ? 'border-brand-500 bg-brand-500/10' : 'hover:border-zinc-700') },
              h('div', { className: 'flex items-center gap-2' }, h('span', { className: 'text-zinc-400' }, Ico.box?.()), h('span', { className: 'text-[13px] font-medium text-zinc-200' }, 'Custom')),
              h('div', { className: 'text-[11px] text-zinc-500 mt-0.5' }, 'Any registry image')),
            filteredImages.map((im) => h('button', { key: im.key, type: 'button', onClick: () => pickImage(im),
              className: 'frame text-left px-3 py-2.5 transition-colors ' + ((!imgCustom && image === im.image) ? 'border-brand-500 bg-brand-500/10' : 'hover:border-zinc-700') },
              h('div', { className: 'flex items-center gap-2 min-w-0' }, Logo(im.iconSlug, im.hex, 18), h('span', { className: 'text-[13px] font-medium text-zinc-200 truncate' }, im.name)),
              h('div', { className: 'text-[11px] text-zinc-500 mt-0.5 font-mono truncate' }, im.image.split(':')[1] || im.blurb))),
            filteredImages.length === 0 && !imgCustom && h('div', { className: 'col-span-3 text-[12px] text-zinc-600 px-1 py-2' }, 'No match — use Custom to paste any image.'),
          ),
          // the image field: editable when Custom, or shows/tunes the picked tag
          (imgCustom || image) && h('div', null,
            h('input', { value: image, onChange: (e) => { setImage(e.target.value); setImgCustom(true); }, placeholder: 'docker.io/library/nginx:1.27.3', autoFocus: imgCustom, className: 'input font-mono' }),
            h('div', { className: 'text-[11px] text-zinc-600 mt-1' }, imgCustom ? 'Must be pinned (:x.y.z or @sha256:…) — floating tags are rejected.' : 'Picked — edit the tag for a different version.')),
        ),
        kind === 'source' && h('div', { className: 'space-y-2' },
          h('input', { value: ctxKey, onChange: (e) => setCtxKey(e.target.value), placeholder: 'build-contexts/<key>.tar.gz', autoFocus: true, className: 'input font-mono' }),
          h('input', { value: dockerfile, onChange: (e) => setDockerfile(e.target.value), placeholder: 'Dockerfile (optional path within context)', className: 'input font-mono' }),
          h('div', { className: 'text-[11px] text-zinc-600' }, 'Upload a build context tarball first; paste its build-contexts/… key.')),
      ),

      // ── STEP 2 — configure ──
      step === 2 && h('div', { className: 'space-y-4' },
        // auto-derived URL, editable
        h('div', { className: 'frame px-3 py-2.5 flex items-center gap-2' },
          h('span', { className: 'text-[11px] uppercase tracking-wider text-zinc-600' }, 'URL'),
          editSlug
            ? h('input', { value: slug, onChange: (e) => { setSlug(e.target.value); setSlugEdited(true); }, pattern: '[a-z0-9][a-z0-9-]*', autoFocus: true, className: 'input font-mono flex-1' })
            : h('span', { className: 'font-mono text-[13px] flex-1 truncate' }, h('span', { className: 'text-brand-300' }, effectiveSlug), h('span', { className: 'text-zinc-600' }, '.apps.…')),
          h('button', { type: 'button', onClick: () => { if (!editSlug && !slugEdited) setSlug(effectiveSlug); setEditSlug(!editSlug); }, className: 'text-[12px] text-zinc-500 hover:text-zinc-300' }, editSlug ? 'done' : 'edit')),

        // Resources — VISIBLE so you actually choose specs before deploying.
        h('div', { className: 'grid grid-cols-4 gap-3' },
          h('div', null, h('div', { className: 'label' }, 'port'),
            h('input', { type: 'number', min: 1, max: 65535, value: port, onChange: (e) => { setPort(e.target.value); setPortDirty(true); }, className: 'input' })),
          h('div', null, h('div', { className: 'label' }, 'cpu'),
            h('input', { type: 'number', min: 1, max: 16, value: cpu, onChange: (e) => setCpu(e.target.value), className: 'input' })),
          h('div', null, h('div', { className: 'label' }, 'ram (MiB)'),
            h('input', { type: 'number', min: 128, max: 32768, step: 128, value: ram, onChange: (e) => setRam(e.target.value), className: 'input' })),
          h('div', null, h('div', { className: 'label' }, 'disk (GiB)'),
            h('input', { type: 'number', min: 1, max: 100, value: disk, onChange: (e) => setDisk(e.target.value), className: 'input' }))),
        h('div', { className: 'text-[11px] text-zinc-600 -mt-1.5' }, 'port = where your app listens ($PORT is injected) · cpu / ram / disk = the VM size'),

        h('div', null, h('div', { className: 'label' }, 'region'),
          h('select', { value: region, onChange: (e) => setRegion(e.target.value), className: 'input' },
            h('option', { value: '' }, 'Any region'),
            regions.map((r) => h('option', { key: r.region, value: r.region }, r.label || r.region)))),

        h('div', null, h('div', { className: 'label' }, 'name (optional)'),
          h('input', { value: name, onChange: (e) => setName(e.target.value), placeholder: effectiveSlug, className: 'input' })),

        h('div', { className: 'frame px-3 py-3' },
          h('div', { className: 'label mb-2' }, 'environment variables'),
          h(EnvEditor, { ui, rows: runtimeRows, onChange: setRuntimeRows, kind: 'runtime' })),

        disclose(advConfig, setAdvConfig, 'Advanced — health check, build args'),
        advConfig && h('div', { className: 'space-y-3' },
          h('div', null, h('div', { className: 'label' }, 'health path (a URL that responds once the app is up)'),
            h('input', { value: healthPath, onChange: (e) => setHealthPath(e.target.value), placeholder: '/', className: 'input font-mono' })),
          h('div', { className: 'frame px-3 py-3' },
            h('div', { className: 'label mb-2' }, 'build variables'),
            h(EnvEditor, { ui, rows: buildRows, onChange: setBuildRows, kind: 'build' }))),
      ),

      err && h('div', { className: 'text-[12px] text-red-400 frame border-red-900/60 bg-red-950/20 px-3 py-2 mt-3' }, err),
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

  // Poll while mid-rollout; slowly once the deploy has stalled.
  useEffect(() => {
    const ms = deployPollMs(app ? [app] : []);
    if (!ms) return;
    const id = setInterval(reload, ms);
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

  return h(Drawer, {
    title: app ? `App · ${app.slug}` : 'App',
    subtitle: app?.url ? app.url.replace(/^https?:\/\//, '').replace(/\/$/, '') : '',
    onClose, width: '720px',
    footer: h('button', { type: 'button', onClick: onClose, className: 'btn-secondary' }, 'close'),
  },
    !app
      ? h('div', { className: 'text-zinc-500 text-[13px] py-6 text-center' }, err || 'loading…')
      : h(React.Fragment, null,
          // action bar
          h('div', { className: 'flex flex-wrap items-center gap-2 mb-4' },
            stateBadge(app),
            app.url && h('a', { href: app.url, target: '_blank', rel: 'noopener noreferrer', className: 'text-brand-400 hover:underline text-[13px] font-mono' },
              app.url.replace(/^https?:\/\//, '').replace(/\/$/, '')),
            h('div', { className: 'flex-1' }),
            h('button', { className: 'btn-secondary text-[12px]', disabled: !!busy, onClick: deploy }, busy === 'deploy' ? 'queuing…' : 'redeploy'),
            h('button', { className: 'btn-secondary text-[12px]', disabled: !!busy, onClick: stop }, 'stop'),
            h('button', { className: 'btn-secondary text-[12px]', disabled: !!busy, onClick: start }, 'start'),
            h('button', { className: 'btn-secondary text-[12px]', disabled: !!busy, onClick: restart }, 'restart'),
          ),
          err && h('div', { className: 'frame border-red-900/60 bg-red-950/20 text-red-300 text-[12px] px-3 py-2 mb-3' }, err),

          // sub-nav (git apps get a "deploy hook" tab for push-to-deploy)
          h('div', { className: 'inline-flex frame overflow-hidden mb-3' },
            ['releases', 'environment', 'logs', ...(wh ? ['deploy hook'] : [])].map((v) => {
              const key = v === 'environment' ? 'env' : v === 'deploy hook' ? 'hook' : v;
              return h('button', {
                key: v, type: 'button',
                onClick: () => setView(key),
                className: 'px-3 py-1 text-[12px] leading-5 ' + (view === key ? 'bg-white text-black' : 'text-zinc-400 hover:text-zinc-200'),
              }, v);
            }),
          ),

          view === 'releases' && h('div', { className: 'frame overflow-x-auto' },
            h('table', { className: 'w-full data-table' },
              h('thead', { className: 'bg-zinc-950 text-zinc-500' },
                h('tr', null, h('th', null, '#'), h('th', null, 'status'), h('th', null, 'source'), h('th', null, 'created'), h('th', { className: 'text-right' }, 'actions'))),
              h('tbody', { className: 'divide-y divide-zinc-900' },
                deployments.length === 0
                  ? h('tr', null, h('td', { colSpan: 5, className: 'py-6 text-center text-zinc-500' }, 'no releases yet'))
                  : deployments.map((d) => h('tr', { key: d.id },
                      h('td', { className: 'text-zinc-200 tabular-nums' }, '#' + d.seq),
                      h('td', null, h('span', { className: 'badge ' + dplTone(d.status) }, d.status)),
                      h('td', { className: 'text-zinc-400 text-[12px] font-mono truncate', style: { maxWidth: 260 } },
                        sourceLabel(d.source)),
                      h('td', { className: 'text-zinc-500 text-[12px] whitespace-nowrap' }, fmtDate(d.createdAt || d.created_at)),
                      h('td', { className: 'text-right whitespace-nowrap' },
                        h('button', { className: 'btn-secondary text-[11px] mr-1', disabled: !!busy, onClick: () => showBuildLog(d) },
                          busy === 'build:' + d.id ? '…' : 'build log'),
                        d.templateId && d.status === 'superseded' && h('button', {
                          className: 'btn-secondary text-[11px]', disabled: !!busy, onClick: () => rollback(d.seq),
                        }, 'roll back'),
                        d.errorMessage && h('span', { className: 'text-[11px] text-red-400 ml-1', title: d.errorMessage }, 'error'),
                      ),
                    )),
              ),
            ),
          ),

          // build log for a selected release
          view === 'build' && h('div', null,
            h('div', { className: 'flex items-center gap-2 mb-2' },
              h('span', { className: 'text-[13px] text-zinc-300' }, buildLog ? `build log · release #${buildLog.seq}` : 'build log'),
              h('div', { className: 'flex-1' }),
              h('button', { className: 'btn-secondary text-[12px]', onClick: () => setView('releases') }, '← releases')),
            h('pre', { className: 'text-[12px] text-zinc-300 font-mono whitespace-pre-wrap break-words max-h-[50vh] overflow-y-auto frame bg-black px-3 py-2' },
              (buildLog && buildLog.text) || 'select a release'),
          ),

          // deploy hook — GitHub push-to-deploy setup (git apps only)
          view === 'hook' && wh && h('div', { className: 'space-y-3' },
            h('div', { className: 'text-[13px] text-zinc-400' },
              'Add this webhook to your GitHub repo (Settings → Webhooks → Add webhook) to auto-deploy on every push.'),
            h('div', { className: 'frame px-3 py-3 space-y-3' },
              h('div', null, h('div', { className: 'label mb-1' }, 'Payload URL'),
                h('div', { className: 'flex items-center gap-2' },
                  h('code', { className: 'text-[12px] text-brand-300 font-mono break-all flex-1' }, whUrl),
                  h('button', { className: 'btn-secondary text-[11px]', onClick: () => { navigator.clipboard?.writeText(whUrl); toast.info('copied'); } }, 'copy'))),
              h('div', null, h('div', { className: 'label mb-1' }, 'Secret'),
                h('div', { className: 'flex items-center gap-2' },
                  h('code', { className: 'text-[12px] text-zinc-300 font-mono break-all flex-1' }, wh.secret),
                  h('button', { className: 'btn-secondary text-[11px]', onClick: () => { navigator.clipboard?.writeText(wh.secret); toast.info('copied'); } }, 'copy'))),
              h('div', { className: 'text-[11px] text-zinc-600' }, 'Content type: application/json · Events: just the push event. Pushes to the app’s tracked branch trigger a blue-green redeploy — the URL never drops.'),
            ),
          ),

          view === 'env' && h(EditEnvSection, { api, ui, app, onSaved: () => { reload(); onChanged?.(); } }),

          view === 'logs' && h('div', null,
            h('div', { className: 'flex items-center gap-2 mb-2' },
              h('span', { className: 'text-[11px] uppercase tracking-wider text-zinc-600' }, 'runtime console'),
              logsFollow && h('span', { className: 'flex items-center gap-1 text-[11px] text-brand-400' },
                h('span', { className: 'w-1.5 h-1.5 rounded-full bg-brand-500 animate-pulse' }), 'live'),
              h('span', { className: 'text-[11px] text-zinc-600' }, `${logs ? logs.split('\n').length : 0} lines`),
              h('div', { className: 'flex-1' }),
              h('button', { className: 'btn-secondary text-[12px]', onClick: () => setLogsFollow((f) => !f) }, logsFollow ? 'pause' : 'follow'),
              h('button', { className: 'btn-secondary text-[12px]', onClick: refreshLogs }, 'refresh')),
            h('pre', { ref: logsRef, className: 'text-[12px] text-zinc-300 font-mono whitespace-pre-wrap break-words h-[46vh] overflow-y-auto frame bg-black px-3 py-2' },
              logs || 'waiting for output…'),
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
    h('div', { className: 'frame px-3 py-3' },
      h('div', { className: 'label mb-2' }, 'build variables'),
      h(EnvEditor, { ui, rows: buildRows, onChange: setBuildRows, kind: 'build' })),
    h('div', { className: 'frame px-3 py-3' },
      h('div', { className: 'label mb-2' }, 'environment variables (secrets encrypted, write-only)'),
      h(EnvEditor, { ui, rows: runtimeRows, onChange: setRuntimeRows, kind: 'runtime' }),
      hasSealedUntouched(runtimeRows) && h('div', { className: 'text-[11px] text-zinc-600 mt-2' }, 'existing secrets are kept unless you enter a new value.')),
    h('div', { className: 'flex items-center gap-3' },
      h('button', { type: 'button', className: 'btn-primary', disabled: busy, onClick: save }, busy ? 'saving…' : 'save + redeploy'),
      msg && h('span', { className: 'text-[12px] text-brand-400' }, msg),
    ),
    err && h('div', { className: 'text-[12px] text-red-400 frame border-red-900/60 bg-red-950/20 px-3 py-2' }, err),
  );
}
