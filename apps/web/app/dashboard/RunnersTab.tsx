// @ts-nocheck — React.createElement port matching the dashboard's untyped
// style (see page.tsx header). Strict types come in the redesign pass.
'use client';


// ── Runners: GitHub Actions jobs on Platinum runner VMs ─────────────────────
// Reads /v1/runners: run history (list, summary, facets, one run), the
// controller's runner VMs and spawn failures, the label catalog with 7-day
// use, the org's repositories, performance, and a finished job's log. Shown
// when Runners is switched on (runners.enabled) and the deployment has a
// runner GitHub App (me.features.runnersEnabled).
//
// Only pages with a backend are here. Tests, rightsizing and the cache come
// with their own endpoints. A live runner VM opens a debug shell (the sandbox
// terminal, ui.TerminalPane) from Live and from a run's drawer.
//
// GitHub's install redirect lands back on the dashboard with installation_id,
// code, state and setup_action in the query string; the tab relays them to
// POST /v1/runners/installations/callback once, then drops them from the URL.

import React, { useEffect, useMemo, useRef, useState } from 'react';

const h = React.createElement as any;

// Only what the dashboard's own classes do not cover: the sub-tab row, the
// stat strip, the charts and the switch. Colours come from the zinc scale and
// the badge tones, which flip under .pt-light.
const CSS = `
.rn-tabs { display: flex; border-bottom: 1px solid var(--color-zinc-800); overflow-x: auto; scrollbar-width: none; margin-bottom: 20px; }
.rn-tabs::-webkit-scrollbar { display: none; }
.rn-tab { height: 36px; padding: 0 12px; white-space: nowrap; font-size: 10.5px; letter-spacing: .16em; text-transform: uppercase; color: var(--color-zinc-500); }
.rn-tab:hover { color: var(--color-zinc-300); }
.rn-tab.on { color: var(--color-zinc-100); box-shadow: inset 0 -1px 0 currentColor; }
.rn-page { display: flex; flex-direction: column; gap: 16px; min-width: 0; }
.rn-page .data-table td, .rn-page .data-table th { white-space: nowrap; }
@media (max-width: 1280px) { .rn-hide-md { display: none; } }
.rn-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.rn-row .rn-push { margin-left: auto; }
.rn-h2 { font: 500 12px/1.4 var(--font-mono); letter-spacing: .12em; text-transform: uppercase; color: var(--color-zinc-400); margin: 0; }
.rn-hint { color: var(--color-zinc-500); font-size: 12px; }
.rn-g { display: inline-block; width: 14px; text-align: center; font-weight: 600; }
.rn-g.running { animation: rn-pulse 1.6s ease-in-out infinite; }
@keyframes rn-pulse { 50% { opacity: .35; } }
@media (prefers-reduced-motion: reduce) { .rn-g.running { animation: none; } }
.rn-tag { border: 1px solid var(--color-zinc-800); padding: 1px 6px; font-size: 11px; color: var(--color-zinc-400); white-space: nowrap; }
.rn-chip { height: 26px; padding: 0 9px; border: 1px solid var(--color-zinc-800); font-size: 12px; display: inline-flex; align-items: center; gap: 6px; color: var(--color-zinc-400); }
.rn-chip.on { border-color: var(--color-zinc-400); color: var(--color-zinc-100); }
.rn-stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); }
.rn-stat { padding: 14px 16px; border-left: 1px solid var(--color-zinc-900); min-width: 0; }
.rn-stat:first-child { border-left: 0; }
.rn-stat .k { font-size: 10px; letter-spacing: .1em; text-transform: uppercase; color: var(--color-zinc-500); }
.rn-stat .v { font: 500 22px/1.3 var(--font-mono); font-variant-numeric: tabular-nums; margin-top: 4px; color: var(--color-zinc-100); }
.rn-stat .d { font-size: 11px; color: var(--color-zinc-500); margin-left: 8px; font-weight: 400; }
.rn-chart { padding: 12px 12px 6px; display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.rn-plot { width: 100%; height: 200px; }
.rn-plot svg { display: block; }
.rn-plot text { font: 400 10px var(--font-mono); fill: var(--color-zinc-500); }
.rn-plot .grid { stroke: var(--color-zinc-900); }
.rn-legend { display: flex; gap: 14px; font-size: 11px; color: var(--color-zinc-500); flex-wrap: wrap; }
.rn-legend i { display: inline-block; width: 8px; height: 8px; margin-right: 6px; }
.rn-switch { width: 30px; height: 16px; border: 1px solid var(--color-zinc-700); position: relative; display: inline-block; vertical-align: middle; }
.rn-switch::after { content: ""; position: absolute; top: 2px; left: 2px; width: 10px; height: 10px; background: var(--color-zinc-600); }
.rn-switch[aria-checked="true"] { border-color: var(--color-zinc-100); }
.rn-switch[aria-checked="true"]::after { left: 16px; background: var(--color-zinc-100); }
.rn-switch:disabled { opacity: .4; cursor: not-allowed; }
.rn-kv { display: grid; grid-template-columns: 110px minmax(0, 1fr); gap: 6px 12px; font-size: 12.5px; margin: 0; }
.rn-kv dt { color: var(--color-zinc-500); } .rn-kv dd { margin: 0; overflow-wrap: anywhere; color: var(--color-zinc-200); }
.rn-bar { display: flex; height: 8px; min-width: 0; }
.rn-bar i { display: block; height: 100%; }
.rn-dim { color: var(--color-zinc-500); }
.rn-grow { width: 99%; max-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rn-n { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
@media (max-width: 860px) {
  .rn-hide-sm { display: none; }
  .rn-stat { border-left: 0; border-top: 1px solid var(--color-zinc-900); }
  .rn-stat:first-child { border-top: 0; }
}
`;

// ── formatting ─────────────────────────────────────────────────────────────

const MIN = 60e3, HR = 3600e3, DAY = 86400e3;
export const dur = (ms) => {
  if (ms == null) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return s + 's';
  if (s < 3600) return Math.floor(s / 60) + 'm ' + String(s % 60).padStart(2, '0') + 's';
  return Math.floor(s / 3600) + 'h ' + String(Math.floor((s % 3600) / 60)).padStart(2, '0') + 'm';
};
export const ago = (iso, now = Date.now()) => {
  if (!iso) return '—';
  const d = now - Date.parse(iso);
  if (d < MIN) return 'just now';
  if (d < HR) return Math.floor(d / MIN) + 'm ago';
  if (d < DAY) return Math.floor(d / HR) + 'h ago';
  return Math.floor(d / DAY) + 'd ago';
};
const num = (n) => Math.round(n).toLocaleString('en-US');
const pct = (n) => (n * 100).toFixed(1) + '%';
const short = (repo) => (repo || '').split('/').pop();
/** "4 vCPU · 24.04", "8 vCPU · 22.04 · arm". */
export const labelShort = (l) => {
  const m = /-(\d+)vcpu-ubuntu-(\d\d)(\d\d)(-arm)?$/.exec(l || '');
  return m ? `${m[1]} vCPU · ${m[2]}.${m[3]}${m[4] ? ' · arm' : ''}` : l;
};
/** The change from `prev` to `cur`, as "+12%"; null when there is nothing to compare. */
export const change = (cur, prev) => {
  if (cur == null || prev == null || prev === 0) return null;
  const c = Math.round(((cur - prev) / prev) * 100);
  return (c > 0 ? '+' : c < 0 ? '−' : '') + Math.abs(c) + '%';
};

const G = {
  ok: ['✓', 'Success', 'b-run'], fail: ['✕', 'Failed', 'b-err'], running: ['●', 'Running', 'b-arch'],
  queued: ['○', 'Queued', 'b-stop'], cancelled: ['–', 'Cancelled', 'b-mut'],
  // Runner VM states.
  creating: ['○', 'Starting', 'b-stop'], booting: ['○', 'Booting', 'b-stop'], idle: ['○', 'Idle, waiting for a job', 'b-mut'],
  busy: ['●', 'Running a job', 'b-arch'], reaping: ['–', 'Stopping', 'b-mut'], done: ['✓', 'Done', 'b-run'], failed: ['✕', 'Failed', 'b-err'],
};
const Glyph = (s) => {
  const [g, title, tone] = G[s] || ['·', s, 'b-mut'];
  return h('span', { className: `rn-g ${tone} ${s === 'running' || s === 'busy' ? 'running' : ''}`, title, 'aria-label': title }, g);
};
const Tag = (s) => h('span', { className: 'rn-tag' }, s);
const td = (cls, ...kids) => h('td', { className: cls }, ...kids);
const th = (cls, label) => h('th', { className: cls, scope: 'col' }, label);

function Table({ heads, children }) {
  return h('div', { className: 'frame overflow-x-auto' },
    h('table', { className: 'w-full data-table' },
      h('thead', { className: 'bg-zinc-950 text-zinc-500' }, h('tr', null, ...heads.map(([label, cls], i) => h('th', { key: i, className: cls || '', scope: 'col' }, label)))),
      h('tbody', { className: 'divide-y divide-zinc-900' }, children)));
}

/** GET with cancellation, and the deployment's "not set up" answer as a value. */
function useGet(api, path, deps = []) {
  const [s, set] = useState({ data: null, err: null, loading: true });
  useEffect(() => {
    if (!path) return;
    let off = false;
    set((x) => ({ ...x, loading: true }));
    api.get(path, { quiet: true })
      .then((data) => !off && set({ data, err: null, loading: false }))
      .catch((e) => !off && set({ data: null, err: e, loading: false }));
    return () => { off = true; };
  }, [api, path, ...deps]);
  return s;
}

const unconfigured = (e) => e?.status === 503 && e?.body?.code === 'runners_unconfigured';

// ── sections: the sidebar drills into Runners ──────────────────────────────
//
// Inside Runners the dashboard's sidebar swaps to this section list (RunnersNav)
// behind a back arrow; the page body follows the selected section. Both read
// one module store, so the sidebar and the page never disagree. Icons are the
// dashboard's own Ico set (page.tsx), passed in.

const NAV = [
  [null, [['start', 'Get started', 'flag'], ['overview', 'Overview', 'overview']]],
  ['Activity', [['runs', 'Runs', 'rows'], ['logs', 'Logs', 'logs'], ['live', 'Live', 'activity'], ['performance', 'Performance', 'gauge']]],
  ['Setup', [['repositories', 'Repositories', 'repo'], ['sticky', 'Sticky disks', 'disk'], ['machines', 'Machines', 'cpu'], ['migrate', 'Migrate', 'migrate']]],
  ['Billing', [['usage', 'Usage', 'receipt']]],
  ['Coming next', [['cache', 'Cache', 'database', 'soon']]],
];
const SECTION_KEYS = NAV.flatMap(([, items]) => items.map(([k]) => k));

const store = { section: null, setup: null, subs: new Set() };
const emit = () => store.subs.forEach((f) => f({ ...store }));
function useStore() {
  const [s, set] = useState(() => ({ ...store }));
  useEffect(() => { store.subs.add(set); return () => { store.subs.delete(set); }; }, []);
  return s;
}
export function goRunners(k) {
  store.section = k;
  try { localStorage.setItem('pt.runners.page', k); } catch {}
  emit();
}
const savedSection = () => {
  try { const p = localStorage.getItem('pt.runners.page'); return SECTION_KEYS.includes(p) ? p : null; } catch { return null; }
};
const copiedKey = 'pt.runners.snippet-copied';
const wasCopied = () => { try { return localStorage.getItem(copiedKey) === '1'; } catch { return false; } };

// The sidebar and the page both keep this fresh: one request in flight, and
// nothing new within 3 s of the last answer, however many of them ask.
let setupInFlight = null, setupAt = 0;
/** Where this org stands: GitHub linked, repositories on, the snippet copied, a first job seen, and its live VMs. */
function loadSetup(api, { force = false } = {}) {
  if (setupInFlight) return setupInFlight;
  if (!force && store.setup && Date.now() - setupAt < 3000) return Promise.resolve(store.setup);
  setupInFlight = fetchSetup(api).finally(() => { setupInFlight = null; setupAt = Date.now(); });
  return setupInFlight;
}
async function fetchSetup(api) {
  const [insts, repos, runs, vms] = await Promise.all([
    api.get('/v1/runners/installations', { quiet: true }).catch(() => null),
    api.get('/v1/runners/repos', { quiet: true }).catch(() => null),
    api.get('/v1/runners/runs?limit=1&range=7d', { quiet: true }).catch(() => null),
    api.get('/v1/runners/vms', { quiet: true }).catch(() => null),
  ]);
  const accounts = insts?.installations || [];
  const repoList = repos?.repos || [];
  const firstJob = !!runs && runs.empty !== 'never';
  const live = (vms?.vms || []).filter((v) => LIVE.has(v.state));
  const s = {
    accounts, repos: repoList, firstJob,
    connected: accounts.length > 0 || firstJob,
    reposOn: repoList.filter((r) => r.enabled).length,
    copied: wasCopied() || firstJob,
    busy: live.filter((v) => v.state === 'busy').length,
    starting: live.filter((v) => v.state !== 'busy').length,
  };
  s.done = [s.connected, s.reposOn > 0 || firstJob, s.copied, firstJob].filter(Boolean).length;
  s.complete = firstJob;
  store.setup = s;
  if (store.section == null) {
    const saved = savedSection();
    store.section = !s.complete ? 'start' : !saved || saved === 'start' ? 'overview' : saved;
  } else if (s.complete && store.section === 'start') store.section = 'overview';   // the first job just landed, or another org
  emit();
  return s;
}
function useSetup(api, { poll = 0 } = {}) {
  const s = useStore();
  useEffect(() => {
    let off = false;
    const tick = () => { if (!off) loadSetup(api).catch(() => {}); };
    tick();
    const t = poll ? setInterval(() => { if (!document.hidden) tick(); }, poll) : null;
    return () => { off = true; if (t) clearInterval(t); };
  }, [api, poll]);
  return s;
}

const NAV_CSS = `
@keyframes rn-slide-in { from { transform: translateX(24px); opacity: 0; } to { transform: none; opacity: 1; } }
.rn-nav { animation: rn-slide-in .22s cubic-bezier(.2,.7,.2,1); }
@media (prefers-reduced-motion: reduce) { .rn-nav { animation: none; } }
.rn-nav-back { width: 100%; display: flex; align-items: center; gap: 10px; height: 40px; padding: 0 16px; color: var(--color-zinc-100); font-size: 14px; font-weight: 500; }
.rn-nav-back .arr { color: var(--color-zinc-500); transition: transform .15s, color .15s; display: inline-flex; }
.rn-nav-back:hover .arr { color: var(--color-zinc-100); transform: translateX(-3px); }
.rn-nav-live { margin-left: auto; display: inline-flex; align-items: center; gap: 6px; font: 500 10.5px var(--font-mono); color: var(--color-zinc-500); letter-spacing: .04em; }
.rn-nav-live i { width: 6px; height: 6px; background: var(--color-zinc-600); }
.rn-nav-live.on i { background: var(--color-brand-500); animation: rn-blink 1.6s ease-in-out infinite; }
@keyframes rn-blink { 50% { opacity: .3; } }
@media (prefers-reduced-motion: reduce) { .rn-nav-live.on i { animation: none; } }
.rn-nav-grp { padding: 14px 16px 4px; font-size: 10px; letter-spacing: .14em; text-transform: uppercase; color: var(--color-zinc-600); }
.rn-nav-prog { margin-left: auto; font: 500 10.5px var(--font-mono); color: var(--color-zinc-500); }
.rn-nav-soon { margin-left: auto; font-size: 9.5px; letter-spacing: .1em; text-transform: uppercase; color: var(--color-zinc-600); }
`;

/** The sidebar while inside Runners: back arrow and live VMs, then the sections. */
export function RunnersNav({ api, Ico, onBack }) {
  const s = useSetup(api, { poll: 30_000 });
  const setup = s.setup;
  const cur = s.section;
  const live = setup ? setup.busy + setup.starting : 0;
  return h('div', { className: 'rn-nav' },
    h('style', null, NAV_CSS),
    h('button', { type: 'button', className: 'rn-nav-back', onClick: onBack, 'aria-label': 'Back to the main menu' },
      h('span', { className: 'arr', 'aria-hidden': 'true' }, Ico.back()), 'Runners',
      setup?.complete && h('span', { className: 'rn-nav-live' + (live ? ' on' : ''), title: `${setup.busy} running a job, ${setup.starting} starting or idle` },
        h('i', { 'aria-hidden': 'true' }), live ? `${live} live` : 'idle')),
    NAV.map(([grp, items]) => {
      const shown = items.filter(([k]) => (k === 'start' ? !setup?.complete : k === 'overview' ? !!setup?.complete : true));
      if (!shown.length) return null;
      return h(React.Fragment, { key: grp || 'top' },
        grp && h('div', { className: 'rn-nav-grp' }, grp),
        shown.map(([k, label, icon, soon]) => h('button', {
          key: k, type: 'button', onClick: () => goRunners(k), 'aria-current': cur === k ? 'page' : undefined,
          style: cur === k ? { boxShadow: 'inset 2px 0 0 var(--color-brand-500)' } : undefined,
          className: 'w-full text-left py-1.5 px-4 text-[14px] flex items-center gap-2.5 ' + (cur === k ? 'bg-brand-500/10 text-brand-400' : soon ? 'text-zinc-500 hover:text-zinc-300' : 'text-zinc-400 hover:text-zinc-100'),
        },
          h('span', { className: 'shrink-0 text-current opacity-90', 'aria-hidden': 'true' }, Ico[icon]?.()),
          h('span', { className: 'truncate' }, label),
          k === 'start' && setup && h('span', { className: 'rn-nav-prog' }, `${setup.done}/4`),
          soon && h('span', { className: 'rn-nav-soon' }, 'Soon'),
        )));
    }),
  );
}

// ── the tab ────────────────────────────────────────────────────────────────

const TITLES = {
  start: ['Get started'], overview: ['Overview', 'The last 24 hours across every repository on Platinum.'],
  runs: ['Runs'], live: ['Live', 'One fresh VM per job, deleted when the job ends.'], performance: ['Performance'],
  repositories: ['Repositories'], sticky: ['Sticky disks', 'A disk per repository that its jobs find as the last successful job left it.'], machines: ['Machines', 'Every machine a job can ask for in runs-on.'],
  migrate: ['Migrate', 'Change one line per job. Paste a workflow to convert it.'], usage: ['Usage', 'Job time on Platinum over the last 7 days, and what the same minutes cost on GitHub-hosted runners.'],
  logs: ['Logs', 'Each finished job\'s log, read from GitHub when you open it.'], cache: ['Cache'],
};

export function RunnersTab({ api, me, ui }) {
  const s = useStore();
  const page = s.section;
  useSetup(api, { poll: page === 'start' ? 5000 : 30_000 });
  const [linked, setLinked] = useState(0);
  useInstallCallback(api, ui, () => { goRunners(s.setup?.complete ? 'repositories' : 'start'); setLinked((n) => n + 1); loadSetup(api, { force: true }); });
  const canManage = me?.role === 'admin' || me?.orgRole === 'owner' || me?.orgRole === 'admin';
  const props = { api, ui, canManage, linked, me, setup: s.setup };
  if (!page) return h('div', null, h('style', null, CSS), h(Table, { heads: [['']] }, ui.SkelRows([{ w: 200 }, { w: 80 }], 4)));
  const [title, sub] = TITLES[page] || [page];
  return h('div', { key: page, className: 'rn-fade' },
    h('style', null, CSS + START_CSS + MORE_CSS + LOG_CSS),
    page !== 'start' && h('div', { className: 'rn-head' }, h('h1', null, title), sub && h('p', null, sub)),
    page === 'start' && h(StartPage, props),
    page === 'overview' && h(OverviewPage, props),
    page === 'runs' && h(RunsPage, props),
    page === 'live' && h(LivePage, props),
    page === 'machines' && h(LabelsPage, props),
    page === 'repositories' && h(ReposPage, props),
    page === 'sticky' && h(StickyPage, props),
    page === 'performance' && h(PerformancePage, props),
    page === 'migrate' && h(MigratePage, props),
    page === 'usage' && h(UsagePage, props),
    page === 'logs' && h(LogsPage, props),
    page === 'cache' && h(SoonPage, { ui, page }),
  );
}

// A rack of three VM slabs, the top one lit: the Runners piece in the
// dashboard's voxel family (EaArt).
const rackArt = (ui, maxH = 118) => {
  const cells = [];
  for (let l = 0; l < 3; l++) for (let x = 0; x < 3; x++) for (let y = 0; y < 2; y++) cells.push({ x, y, l, p: l === 2 ? 1 : 0 });
  return ui.eaVoxelSvg ? ui.eaVoxelSvg(cells, maxH) : ui.EaArt?.layers?.();
};

function SoonPage({ ui, page }) {
  const what = {
    cache: ['A cache next to your runners is next', 'actions/cache and Docker layers restored over the local network, so a warm job skips the download.', rackArt(ui)],
  }[page];
  return h('div', { className: 'frame py-14' }, h(ui.EmptyState, { art: what[2], title: what[0], hint: what[1] }));
}

// ── get started: the first-day flow ────────────────────────────────────────

const START_CSS = `
.rn-fade { animation: rn-fade .18s ease-out; }
@keyframes rn-fade { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: none; } }
@media (prefers-reduced-motion: reduce) { .rn-fade { animation: none; } }
.rn-head { margin-bottom: 20px; }
.rn-head h1 { font: 500 18px/1.3 var(--font-mono); color: var(--color-zinc-100); margin: 0; }
.rn-head p { margin: 4px 0 0; color: var(--color-zinc-500); font-size: 13px; }
.rn-start { max-width: 820px; display: flex; flex-direction: column; gap: 24px; }
.rn-hero { display: flex; align-items: center; gap: 28px; }
.rn-hero h1 { font: 500 22px/1.3 var(--font-mono); color: var(--color-zinc-100); margin: 0; }
.rn-hero p { margin: 8px 0 0; color: var(--color-zinc-400); font-size: 13.5px; line-height: 1.55; max-width: 520px; }
.rn-hero .art { flex: none; margin-left: auto; }
@media (max-width: 860px) { .rn-hero .art { display: none; } }
.rn-facts { display: flex; gap: 22px; margin-top: 14px; font-size: 12px; color: var(--color-zinc-500); flex-wrap: wrap; }
.rn-facts b { color: var(--color-zinc-200); font: 500 13px var(--font-mono); margin-right: 6px; }
.rn-steps { border: 1px solid var(--color-zinc-800); }
.rn-step { display: grid; grid-template-columns: 28px minmax(0, 1fr); gap: 0 14px; padding: 16px 18px; border-top: 1px solid var(--color-zinc-900); transition: background .2s; }
.rn-step:first-child { border-top: 0; }
.rn-step.on { background: color-mix(in srgb, var(--color-zinc-900) 45%, transparent); }
.rn-dot { width: 24px; height: 24px; border: 1px solid var(--color-zinc-700); display: grid; place-items: center; font: 500 11px var(--font-mono); color: var(--color-zinc-500); }
.rn-step.on .rn-dot { border-color: var(--color-zinc-200); color: var(--color-zinc-100); }
.rn-step.done .rn-dot { border-color: var(--color-zinc-100); background: var(--color-zinc-100); color: var(--color-zinc-950); }
.rn-step-t { display: flex; align-items: center; gap: 10px; min-height: 24px; font-size: 14px; color: var(--color-zinc-400); }
.rn-step.on .rn-step-t { color: var(--color-zinc-100); }
.rn-step.done .rn-step-t { color: var(--color-zinc-300); }
.rn-step-t .rn-push { margin-left: auto; font: 12px var(--font-mono); color: var(--color-zinc-500); }
.rn-step-b { grid-column: 2; margin-top: 12px; display: flex; flex-direction: column; gap: 12px; }
.rn-gh { display: inline-flex; align-items: center; gap: 10px; height: 38px; padding: 0 16px; background: var(--color-zinc-100); color: var(--color-zinc-950); font-size: 13.5px; font-weight: 500; }
.rn-gh:hover { background: #fff; } .rn-gh:disabled { opacity: .5; cursor: not-allowed; }
.rn-mach { display: grid; grid-template-columns: repeat(auto-fill, minmax(124px, 1fr)); gap: 8px; }
.rn-mc { border: 1px solid var(--color-zinc-800); padding: 10px 12px; text-align: left; display: flex; flex-direction: column; gap: 3px; transition: border-color .15s; }
.rn-mc:hover { border-color: var(--color-zinc-600); }
.rn-mc.sel { border-color: var(--color-zinc-100); box-shadow: inset 0 0 0 1px var(--color-zinc-100); }
.rn-mc .top { display: flex; align-items: center; gap: 8px; color: var(--color-zinc-500); }
.rn-mc .v { font: 500 15px var(--font-mono); color: var(--color-zinc-100); }
.rn-mc .m { font-size: 11.5px; color: var(--color-zinc-500); font-variant-numeric: tabular-nums; }
.rn-mc:disabled { opacity: .45; cursor: not-allowed; }
.rn-yaml { position: relative; background: var(--color-zinc-950); border: 1px solid var(--color-zinc-800); padding: 12px 14px; font: 12.5px/1.65 var(--font-mono); color: var(--color-zinc-500); white-space: pre; overflow-x: auto; }
.rn-yaml b { color: var(--color-zinc-100); font-weight: 500; }
.rn-yaml .cp { position: absolute; top: 8px; right: 8px; }
.rn-wait { display: flex; align-items: center; gap: 14px; font-size: 13px; color: var(--color-zinc-400); }
.rn-radar { width: 10px; height: 10px; background: var(--color-brand-500); position: relative; flex: none; }
.rn-radar::after { content: ""; position: absolute; inset: -6px; border: 1px solid var(--color-brand-500); animation: rn-ping 1.6s ease-out infinite; }
@keyframes rn-ping { from { transform: scale(.5); opacity: 1; } to { transform: scale(1.7); opacity: 0; } }
@media (prefers-reduced-motion: reduce) { .rn-radar::after { animation: none; } }
.rn-repo-row { display: flex; align-items: center; gap: 10px; padding: 9px 0; border-top: 1px solid var(--color-zinc-900); font-size: 13px; color: var(--color-zinc-300); }
.rn-repo-row:first-child { border-top: 0; }
.rn-repo-row .ic { color: var(--color-zinc-500); display: inline-flex; }
.rn-repo-row .rn-push { margin-left: auto; }
`;

function StartPage({ api, ui, canManage, setup }) {
  const Ico = ui.Ico;
  const [busy, setBusy] = useState('');
  const [label, setLabel] = useState(() => { try { return localStorage.getItem('pt.runners.label') || 'platinum-4vcpu-ubuntu-2404'; } catch { return 'platinum-4vcpu-ubuntu-2404'; } });
  const cat = useGet(api, '/v1/runners/labels');
  if (!setup) return null;
  const s1 = setup.connected, s2 = setup.reposOn > 0 || setup.firstJob, s3 = setup.copied, s4 = setup.firstJob;
  const active = !s1 ? 1 : !s2 ? 2 : !s3 ? 3 : !s4 ? 4 : 0;
  const connect = () => { setBusy('connect'); api.post('/v1/runners/installations/start').then((r) => { window.location.href = r.url; }).catch(() => setBusy('')); };
  const toggle = (r) => { setBusy(r.full_name); api.patch(`/v1/runners/repos/${r.full_name}`, { enabled: !r.enabled }).then(() => loadSetup(api, { force: true })).catch(() => {}).finally(() => setBusy('')); };
  const pick = (l) => { setLabel(l); try { localStorage.setItem('pt.runners.label', l); } catch {} };
  const markCopied = () => { try { localStorage.setItem(copiedKey, '1'); } catch {} loadSetup(api, { force: true }); };
  const labels = (cat.data?.labels || []).filter((l) => l.label.endsWith('-ubuntu-2404'));
  const cheapest = labels[0];
  const Step = (n, done, title, right, body) => h('div', { className: 'rn-step' + (done ? ' done' : active === n ? ' on' : '') },
    h('div', { className: 'rn-dot' }, done ? Ico.check() : n),
    h('div', { className: 'rn-step-t' }, title, right && h('span', { className: 'rn-push' }, right)),
    active === n && body && h('div', { className: 'rn-step-b' }, body));
  const accounts = setup.accounts.map((a) => a.account_login).join(', ');
  const yaml = h('div', { className: 'rn-yaml' },
    'jobs:\n  build:\n    ', h('b', null, 'runs-on: ' + label), '\n    steps:\n      - uses: actions/checkout@v4\n      - run: make test',
    h('span', { className: 'cp', onClick: markCopied }, ui.CopyButton && h(ui.CopyButton, { value: 'runs-on: ' + label })));
  return h('div', { className: 'rn-start' },
    h('div', { className: 'rn-hero' },
      h('div', null,
        h('h1', null, 'Run your GitHub Actions on Platinum'),
        h('p', null, 'Every job gets its own fresh VM that boots in seconds and is deleted when the job ends. Change one line in a workflow and it runs here.'),
        h('div', { className: 'rn-facts' },
          cheapest && h('span', null, h('b', null, `${Math.round((1 - cheapest.price_per_minute_usd / cheapest.hosted_price_per_minute_usd) * 100)}%`), 'less than GitHub-hosted'),
          h('span', null, h('b', null, '4'), 'steps, about five minutes'))),
      h('div', { className: 'art ea' }, rackArt(ui, 128))),
    h('div', { className: 'rn-steps' },
      Step(1, s1, h(React.Fragment, null, Ico.github(15), 'Connect GitHub'), s1 && accounts,
        h(React.Fragment, null,
          h('div', { className: 'rn-hint' }, 'Install the Platinum Runners app on your GitHub organization and choose which repositories it can see.'),
          h('div', null, h('button', { type: 'button', className: 'rn-gh', disabled: !canManage || busy === 'connect', onClick: connect },
            Ico.github(16), busy === 'connect' ? 'Opening GitHub…' : 'Connect GitHub')),
          !canManage && h('div', { className: 'rn-hint' }, 'Only an owner or admin of this organization can connect GitHub. Ask one of them, or have them make you an admin.'))),
      Step(2, s2, h(React.Fragment, null, Ico.repo(), 'Choose repositories'), s2 && !setup.firstJob && `${setup.reposOn} on`,
        h(React.Fragment, null,
          h('div', { className: 'rn-hint' }, 'Turn on the repositories whose jobs should run here. Everything else keeps running where it does today.'),
          h('div', null, setup.repos.map((r) => h('div', { key: r.full_name, className: 'rn-repo-row' },
            h('span', { className: 'ic' }, Ico.repo()), r.full_name, h('span', { className: 'rn-dim' }, r.private ? 'Private' : 'Public'),
            h('span', { className: 'rn-push' }, h('button', { type: 'button', className: 'rn-switch', role: 'switch', 'aria-checked': r.enabled, 'aria-label': `Run ${r.full_name} on Platinum`, disabled: !canManage || busy === r.full_name, onClick: () => toggle(r) }))))))),
      Step(3, s3, h(React.Fragment, null, Ico.cpu(), 'Point a workflow at Platinum'), s3 && !setup.firstJob && labelShort(label),
        h(React.Fragment, null,
          h('div', { className: 'rn-hint' }, 'Pick a machine and set it as runs-on in a job. Billed per second.'),
          h('div', { className: 'rn-mach' }, labels.map((l) => h('button', {
            key: l.label, type: 'button', className: 'rn-mc' + (label === l.label ? ' sel' : ''), onClick: () => pick(l.label),
          }, h('span', { className: 'top' }, Ico.cpu(), h('span', { className: 'v' }, `${l.vcpu} vCPU`)),
            h('span', { className: 'm' }, `${l.memory_gb} GB RAM`), h('span', { className: 'm' }, `$${l.price_per_minute_usd.toFixed(4)}/min`)))),
          yaml,
          h('div', { className: 'rn-row' },
            h('button', { type: 'button', className: 'btn-primary', onClick: markCopied }, 'I added it'),
            h('button', { type: 'button', className: 'btn-ghost', onClick: () => goRunners('migrate') }, 'Convert a whole workflow')))),
      Step(4, s4, h(React.Fragment, null, Ico.activity(), 'Run your first job'), null,
        h('div', { className: 'rn-wait' }, h('span', { className: 'rn-radar', 'aria-hidden': 'true' }),
          'Waiting for a job. Push a commit to a turned-on repository and it shows up here within seconds.')),
    ),
  );
}

/** Relay GitHub's install redirect (in the query string) to the control plane, once. */
function useInstallCallback(api, ui, onLinked) {
  const done = useRef(false);
  useEffect(() => {
    if (done.current || typeof window === 'undefined') return;
    const q = new URLSearchParams(window.location.search);
    const state = q.get('state');
    if (!state || !(q.get('installation_id') || q.get('setup_action'))) return;
    done.current = true;
    const body = {
      state, setup_action: q.get('setup_action') || undefined, code: q.get('code') || undefined,
      installation_id: q.get('installation_id') ? Number(q.get('installation_id')) : undefined,
    };
    for (const k of ['state', 'installation_id', 'code', 'setup_action']) q.delete(k);
    const rest = q.toString();
    window.history.replaceState(null, '', window.location.pathname + (rest ? '?' + rest : '') + window.location.hash);
    api.post('/v1/runners/installations/callback', body).then((r) => {
      if (r?.requested) ui.toast.info('Installation requested: an owner of the GitHub account has to approve it');
      else if (r?.linked) ui.toast.success(`Connected ${r.account}: ${r.repos} repositor${r.repos === 1 ? 'y' : 'ies'}`);
      onLinked();
    }).catch(() => {});   // the API wrapper toasts the refusal
  }, []);
}

function NotSetUp({ ui }) {
  return h('div', { className: 'py-12' }, h(ui.EmptyState, {
    art: ui.EaArt?.layers?.(),
    title: 'Runners are not set up on this deployment',
    hint: 'An operator connects a runner GitHub App first.',
  }));
}

function Failed({ err }) {
  return h('div', { className: 'frame text-red-300 text-[13px] px-3 py-2' }, String(err?.message || err));
}

// ── runs ───────────────────────────────────────────────────────────────────

const RANGES = ['1h', '4h', '12h', '1d', '2d', '7d'];
const STATES = ['ok', 'fail', 'cancelled', 'running', 'queued'];

function RunsPage({ api, ui }) {
  const [view, setView] = useState('workflows');
  const [range, setRange] = useState('1d');
  const [q, setQ] = useState('');
  const [qLive, setQLive] = useState('');
  const [status, setStatus] = useState('');
  const [repo, setRepo] = useState('');
  const [workflow, setWorkflow] = useState('');
  const [branch, setBranch] = useState('');
  const [y, setY] = useState('duration');
  const [more, setMore] = useState({ rows: [], next: null });
  const [open, setOpen] = useState(null);
  useEffect(() => { const t = setTimeout(() => setQ(qLive.trim()), 250); return () => clearTimeout(t); }, [qLive]);

  const qs = useMemo(() => {
    const p = new URLSearchParams({ view, range });
    if (q) p.set('q', q);
    if (repo) p.set('repo', repo);
    if (workflow) p.set('workflow', workflow);
    if (branch) p.set('branch', branch);
    return p;
  }, [view, range, q, repo, workflow, branch]);
  const withStatus = (extra = {}) => { const p = new URLSearchParams(qs); if (status) p.set('status', status); for (const [k, v] of Object.entries(extra)) p.set(k, v); return p.toString(); };
  const list = useGet(api, `/v1/runners/runs?${withStatus({ limit: '50' })}`);
  const sum = useGet(api, `/v1/runners/runs/summary?${withStatus({ y })}`);
  const facets = useGet(api, `/v1/runners/runs/facets?${qs.toString()}`);
  useEffect(() => setMore({ rows: [], next: null }), [list.data]);

  if (unconfigured(list.err)) return h(NotSetUp, { ui });
  // The API picks the view: jobs until workflow runs are on record for the week.
  const shownView = list.data?.view || view;
  const jobs = shownView === 'jobs';
  const rows = [...(list.data?.rows || []), ...more.rows];
  const next = more.next ?? list.data?.next;
  const loadMore = () => api.get(`/v1/runners/runs?${withStatus({ limit: '50', cursor: next })}`, { quiet: true })
    .then((r) => setMore((m) => ({ rows: [...m.rows, ...r.rows], next: r.next ?? null })) ).catch(() => {});
  const counts = sum.data?.counts || {};
  const opt = (k) => (facets.data?.[k] || []).map((f) => f.value);
  const select = (value, set, name, opts) => h('select', {
    className: 'input', value, 'aria-label': name, onChange: (e) => set(e.target.value), style: { width: 'auto', minWidth: 0 },
  }, h('option', { value: '' }, name), ...opts.map((o) => h('option', { key: o, value: o }, o)));

  return h('div', { className: 'rn-page' },
    h('div', { className: 'rn-row' },
      h(ui.Segmented, { ariaLabel: 'View', value: shownView, onChange: setView, options: [{ key: 'workflows', label: 'Workflows' }, { key: 'jobs', label: 'Jobs' }] }),
      list.data && list.data.view === 'jobs' && view === 'workflows' && h('span', { className: 'rn-hint rn-hide-sm' }, 'Workflow runs appear once GitHub reports them for the week'),
      h('div', { className: 'rn-push' }, h(ui.Segmented, { ariaLabel: 'Range', value: range, onChange: setRange, options: RANGES.map((r) => ({ key: r, label: r })) })),
    ),
    h('div', { className: 'rn-row' },
      h(ui.SearchInput, { value: qLive, onChange: setQLive, placeholder: 'Search runs, #PR or a commit', className: 'flex-1 min-w-[180px]' }),
      select(repo, setRepo, 'Repository', opt('repo')),
      select(workflow, setWorkflow, 'Workflow', opt('workflow')),
      h('span', { className: 'rn-hide-sm' }, select(branch, setBranch, 'Branch', opt('branch'))),
    ),
    h('div', { className: 'frame rn-chart' },
      h('div', { className: 'rn-row' },
        ...STATES.filter((s) => counts[s] || status === s).map((s) => h('button', {
          key: s, type: 'button', className: 'rn-chip' + (status === s ? ' on' : ''), 'aria-pressed': status === s,
          onClick: () => setStatus(status === s ? '' : s),
        }, Glyph(s), h('span', { className: 'tabular-nums' }, num(counts[s])))),
        sum.data && h('span', { className: 'rn-push rn-hint tabular-nums rn-hide-sm' },
          `p50 ${dur(sum.data.p50_ms)} · p90 ${dur(sum.data.p90_ms)}${jobs ? ` · queue p50 ${dur(sum.data.queue_p50_ms)}` : ''}`),
        jobs && h(ui.Segmented, { ariaLabel: 'Chart', value: y, onChange: setY, options: [{ key: 'duration', label: 'Duration' }, { key: 'queue', label: 'Queue' }] }),
      ),
      h(Scatter, { summary: sum.data, label: jobs && y === 'queue' ? 'queue time' : 'duration' }),
      sum.data?.waiting?.length > 0 && h('div', { className: 'rn-hint' },
        'Waiting: ' + sum.data.waiting.map((w) => `${w.reason} (${num(w.n)})`).join(' · ')),
    ),
    list.err ? h(Failed, { err: list.err })
      : !list.data ? h(Table, { heads: [['']] }, ui.SkelRows([{ w: 14 }, { w: 260 }, { w: 60 }, { w: 60 }, { w: 50, num: true }], 6))
      : rows.length === 0 ? h('div', { className: 'frame py-10' }, h(ui.EmptyState, {
          title: list.data.empty === 'never' ? 'No runner jobs yet' : `No ${jobs ? 'jobs' : 'runs'} match`,
          hint: list.data.empty === 'never'
            ? 'Set runs-on to a label from Labels in a workflow of an enabled repository.'
            : list.data.empty === 'filters' ? 'Clear a filter or widen the time range.' : 'Nothing in this time range: widen it.',
        }))
      : h(React.Fragment, null,
          jobs ? h(Table, { heads: [[''], ['Job'], ['Repository'], ['Label', 'rn-hide-sm'], ['Author', 'rn-hide-sm'], ['Started', 'text-right rn-hide-sm'], ['Queue', 'text-right rn-hide-sm'], ['Duration', 'text-right']] },
              rows.map((r) => h('tr', { key: r.id, className: 'cursor-pointer', onClick: () => setOpen(r.run_id) },
                td('', Glyph(r.state)),
                td('rn-grow', r.workflow && h('span', { className: 'rn-dim' }, r.workflow + ' › '), h('span', { className: 'text-zinc-200' }, r.name),
                  r.waiting && h('span', { className: 'rn-dim' }, ' · ' + r.waiting)),
                td('', Tag(short(r.repo))), td('rn-hide-sm', Tag(labelShort(r.label))),
                td('rn-dim rn-hide-sm', r.actor || '—'), td('rn-n rn-dim rn-hide-sm', ago(r.created_at)),
                td('rn-n rn-hide-sm', dur(r.queue_ms)), td('rn-n', dur(r.duration_ms)))))
            : h(Table, { heads: [[''], ['Workflow'], ['Repository'], ['Branch', 'rn-hide-sm'], ['Author', 'rn-hide-sm'], ['Started', 'text-right rn-hide-sm'], ['Duration', 'text-right']] },
              rows.map((r) => h('tr', { key: r.id, className: 'cursor-pointer', onClick: () => setOpen(r.id) },
                td('', Glyph(r.state)),
                td('rn-grow', h('span', { className: 'text-zinc-200' }, r.workflow), ' ',
                  h('span', { className: 'rn-dim' }, r.failed_job ? `failed in ${r.failed_job}` : r.waiting ? `waiting · ${r.waiting}` : (r.title || ''))),
                td('', Tag(short(r.repo))), td('rn-hide-sm', r.branch ? Tag(r.branch) : '—'),
                td('rn-dim rn-hide-sm', r.actor || '—'), td('rn-n rn-dim rn-hide-sm', ago(r.created_at)),
                td('rn-n', h('span', { title: r.workflow_p50_ms ? `usually ${dur(r.workflow_p50_ms)}` : undefined }, dur(r.duration_ms))))),
            ),
          next && h('div', { className: 'flex justify-center' }, h('button', { type: 'button', className: 'btn-secondary', onClick: loadMore }, 'Show 50 more')),
        ),
    open && h(RunDrawer, { api, ui, runId: open, onClose: () => setOpen(null) }),
  );
}

const SEG = { queue: ['Queue', 'bg-zinc-600'], boot: ['Boot', 'bg-zinc-500'], pickup: ['Pickup', 'bg-zinc-400'], run: ['Run', 'bg-zinc-200'], teardown: ['Teardown', 'bg-zinc-700'] };

function RunDrawer({ api, ui, runId, onClose }) {
  const d = useGet(api, `/v1/runners/runs/${runId}`);
  const [shell, setShell] = useState(null);
  if (shell) return h(ShellDrawer, { api, ui, sandboxId: shell, onClose: () => setShell(null) });
  const r = d.data?.run;
  const title = r ? r.workflow : d.data?.workflow || 'Run';
  const longest = Math.max(1, ...(d.data?.jobs || []).map((j) => j.timeline.reduce((a, s) => a + s.ms, 0)));
  // The log shown under the jobs: the one picked, else the first failed job's.
  const [picked, setPicked] = useState(null);
  const logJob = (d.data?.jobs || []).find((j) => j.id === picked) || (picked == null ? (d.data?.jobs || []).find((j) => j.state === 'fail') : null);
  return h(ui.Drawer, { title, subtitle: r?.title || d.data?.repo, onClose, width: '760px' },
    d.err ? h(Failed, { err: d.err }) : !d.data ? h('div', { className: 'rn-hint' }, 'loading…') : h('div', { className: 'rn-page' },
      h('dl', { className: 'rn-kv' },
        h('dt', null, 'Repository'), h('dd', null, d.data.repo),
        d.data.branch && h(React.Fragment, null, h('dt', null, 'Branch'), h('dd', null, h('code', null, d.data.branch), r?.pr ? ` · #${r.pr}` : '')),
        d.data.sha && h(React.Fragment, null, h('dt', null, 'Commit'), h('dd', null, h('code', null, d.data.sha.slice(0, 12)))),
        r?.actor && h(React.Fragment, null, h('dt', null, 'Author'), h('dd', null, r.actor)),
        r && h(React.Fragment, null, h('dt', null, 'Status'), h('dd', null, Glyph(r.state), ' ', G[r.state]?.[1] || r.state)),
        r && h(React.Fragment, null, h('dt', null, 'Started'), h('dd', null, ago(r.created_at))),
        r && h(React.Fragment, null, h('dt', null, 'Duration'), h('dd', null, dur(r.duration_ms))),
        d.data.html_url && h(React.Fragment, null, h('dt', null, 'GitHub'), h('dd', null,
          h('a', { href: d.data.html_url, target: '_blank', rel: 'noopener noreferrer', className: 'link' }, 'Open the run'))),
      ),
      h('div', { className: 'rn-h2' }, 'Jobs on Platinum'),
      h(Table, { heads: [[''], ['Job'], ['Machine', 'rn-hide-sm'], ['Queue', 'text-right'], ['Duration', 'text-right'], ['', 'text-right']] },
        d.data.jobs.map((j) => h('tr', {
          key: j.id, className: 'cursor-pointer' + (logJob?.id === j.id ? ' bg-zinc-900' : ''), title: 'Show this job\'s log',
          onClick: () => setPicked(logJob?.id === j.id ? -1 : j.id),
        },
          td('', Glyph(j.state)),
          td('rn-grow', h('span', { className: 'text-zinc-200', title: j.waiting || undefined }, j.name)),
          td('rn-hide-sm rn-dim', j.machine || j.label),
          td('rn-n rn-dim', dur(j.queue_ms)), td('rn-n', dur(j.duration_ms)),
          td('rn-n', canShell(j.vm_state, j.sandbox_id) && ShellBtn(ui, () => setShell(j.sandbox_id)))))),
      d.data.jobs.some((j) => j.waiting) && h('div', { className: 'rn-hint' }, d.data.jobs.find((j) => j.waiting).waiting),
      logJob && h(React.Fragment, null,
        h('div', { className: 'rn-h2' }, `Log · ${logJob.name}`),
        h(JobLog, { key: logJob.id, api, ui, job: logJob })),
      d.data.jobs.some((j) => j.timeline.length) && h(React.Fragment, null,
        h('div', { className: 'rn-row' }, h('div', { className: 'rn-h2' }, 'Timeline'),
          h('div', { className: 'rn-legend rn-push' }, ...Object.entries(SEG).map(([k, [n, c]]) => h('span', { key: k }, h('i', { className: c }), n)))),
        h('div', { className: 'flex flex-col gap-2' },
          d.data.jobs.filter((j) => j.timeline.length).map((j) => h('div', { key: j.id, className: 'grid items-center gap-3', style: { gridTemplateColumns: 'minmax(0, 140px) minmax(0, 1fr) 64px' } },
            h('span', { className: 'rn-grow text-[12px] text-zinc-400', style: { maxWidth: 140 } }, j.name),
            h('div', { className: 'rn-bar', title: j.timeline.map((s) => `${SEG[s.key][0]} ${dur(s.ms)}`).join(' · ') },
              ...j.timeline.map((s, i) => h('i', { key: i, className: SEG[s.key][1], style: { width: `${(s.ms / longest) * 100}%` } }))),
            h('span', { className: 'rn-n text-[12px] text-zinc-500' }, dur(j.timeline.reduce((a, s) => a + s.ms, 0))))),
        )),
    ));
}

// ── job logs ───────────────────────────────────────────────────────────────
//
// GET /v1/runners/jobs/:id/logs reads a finished job's log from GitHub. The log
// has no step markers: a step starts at `##[group]Run <what>`, `Post job
// cleanup.` or `Cleaning up orphan processes` ("Complete job"), and everything
// before the first is "Set up job". Other ##[group]/##[endgroup] pairs fold
// inside a step; ##[error], ##[warning] and ##[notice] lines are coloured.

const LOG_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z ?/;
// CSI sequences (colours, cursor moves) and OSC sequences (titles, links).
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const LOG_KIND = [['##[error]', 'error'], ['##[warning]', 'warning'], ['##[notice]', 'notice'], ['##[debug]', 'debug'], ['##[group]', 'group'], ['[command]', 'command']];

/** A job log as steps of numbered lines: timestamps and colour codes off, each line with its kind. */
export function parseJobLog(text) {
  const steps = [];
  const body = String(text || '').replace(/^﻿/, '').split(/\r?\n/);
  if (body.length && body[body.length - 1] === '') body.pop();
  body.forEach((raw, i) => {
    let t = raw.replace(LOG_TS, '').replace(ANSI, '');
    const run = /^##\[group\](Run .*)$/.exec(t);
    const starts = run ? run[1].slice(0, 200) : t === 'Post job cleanup.' ? 'Post job cleanup' : t.startsWith('Cleaning up orphan processes') ? 'Complete job' : null;
    let cur = steps[steps.length - 1];
    if (!cur || (starts && cur.lines.length)) { cur = { name: starts || 'Set up job', failed: false, lines: [] }; steps.push(cur); }
    if (t.startsWith('##[endgroup]')) return;
    let kind = '';
    for (const [p, k] of LOG_KIND) if (t.startsWith(p)) { kind = k; t = t.slice(p.length); break; }
    if (kind === 'error') cur.failed = true;
    cur.lines.push({ n: i + 1, text: t, kind });
  });
  return steps;
}

const LOG_CSS = `
.rn-log { border: 1px solid var(--color-zinc-800); font: 400 12px/1.55 var(--font-mono); min-width: 0; }
.rn-log-step > summary { display: flex; gap: 8px; align-items: center; padding: 6px 10px; cursor: pointer; color: var(--color-zinc-300); border-top: 1px solid var(--color-zinc-900); list-style: none; }
.rn-log-step:first-child > summary { border-top: 0; }
.rn-log-step > summary::-webkit-details-marker { display: none; }
.rn-log-step > summary::before { content: '›'; width: 10px; color: var(--color-zinc-500); transition: transform .12s; }
.rn-log-step[open] > summary::before { transform: rotate(90deg); }
.rn-log-step.failed > summary { color: var(--color-red-300); }
.rn-log-lines { max-height: 520px; overflow: auto; padding: 4px 0 8px; }
.rn-log-l { display: grid; grid-template-columns: 56px minmax(0, 1fr); gap: 10px; padding: 0 10px; color: var(--color-zinc-300); }
.rn-log-l .n { text-align: right; color: var(--color-zinc-600); user-select: none; }
.rn-log-l .t { white-space: pre-wrap; overflow-wrap: anywhere; }
.rn-log-l.error { color: var(--color-red-300); background: color-mix(in srgb, var(--color-red-500) 8%, transparent); }
.rn-log-l.warning { color: var(--color-amber-300); }
.rn-log-l.notice, .rn-log-l.command { color: var(--color-sky-300); }
.rn-log-l.debug { color: var(--color-zinc-500); }
.rn-log-l.group { color: var(--color-zinc-100); font-weight: 500; }
`;

// Rendered lines per open step; a longer step shows its tail (where a failure prints) behind a button.
const STEP_LINES = 3000;

/** One job's log, folded by step: failed steps open, a find box, download and GitHub links. */
function JobLog({ api, ui, job }) {
  const done = job.state !== 'running' && job.state !== 'queued';
  const d = useGet(api, done ? `/v1/runners/jobs/${job.id}/logs` : null);
  const steps = useMemo(() => (d.data ? parseJobLog(d.data.text) : []), [d.data]);
  const [open, setOpen] = useState(null);
  const [q, setQ] = useState('');
  const [full, setFull] = useState({});
  if (!done) return h('div', { className: 'rn-hint' }, 'GitHub publishes the log when the job finishes.');
  if (d.err) return h('div', { className: 'frame text-[13px] px-3 py-2 text-zinc-400' }, d.err.body?.error || d.err.message);
  if (!d.data) return h('div', { className: 'rn-hint' }, 'Reading the log from GitHub…');
  const opened = open ?? new Set(steps.flatMap((s, i) => (s.failed ? [i] : [])));
  const toggle = (i, on) => setOpen(() => { const n = new Set(opened); on ? n.add(i) : n.delete(i); return n; });
  const download = () => {
    const url = URL.createObjectURL(new Blob([d.data.text], { type: 'text/plain' }));
    const a = Object.assign(document.createElement('a'), { href: url, download: `job-${job.id}.log` });
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const line = (l) => h('div', { key: l.n, className: `rn-log-l ${l.kind}` }, h('span', { className: 'n' }, l.n), h('span', { className: 't' }, l.text));
  const needle = q.trim().toLowerCase();
  const hits = needle ? steps.flatMap((s) => s.lines.filter((l) => l.text.toLowerCase().includes(needle))) : null;
  return h('div', { className: 'flex flex-col gap-2' },
    h('div', { className: 'rn-row' },
      h(ui.SearchInput, { value: q, onChange: setQ, placeholder: 'Find in the log', className: 'flex-1 min-w-[160px]' }),
      h('button', { type: 'button', className: 'btn-secondary', onClick: download }, 'Download'),
      (d.data.html_url || job.html_url) && h('a', { href: d.data.html_url || job.html_url, target: '_blank', rel: 'noopener noreferrer', className: 'link text-[12.5px]' }, 'Open on GitHub'),
    ),
    d.data.truncated && h('div', { className: 'rn-hint' }, `Showing the first ${(d.data.bytes / 1048576).toFixed(0)} MB of the log. Download it from GitHub for the rest.`),
    h('div', { className: 'rn-log' },
      hits ? h('div', { className: 'rn-log-lines' },
        hits.length ? hits.slice(0, 500).map(line) : h('div', { className: 'rn-log-l' }, h('span'), h('span', { className: 't rn-dim' }, 'No line matches.')),
        hits.length > 500 && h('div', { className: 'rn-log-l' }, h('span'), h('span', { className: 't rn-dim' }, `${num(hits.length - 500)} more matches`)))
      : steps.length === 0 ? h('div', { className: 'rn-log-l' }, h('span'), h('span', { className: 't rn-dim' }, 'The log is empty.'))
      : steps.map((s, i) => {
          const isOpen = opened.has(i);
          const cut = !full[i] && s.lines.length > STEP_LINES;
          return h('details', { key: i, open: isOpen, className: 'rn-log-step' + (s.failed ? ' failed' : ''), onToggle: (e) => e.currentTarget.open !== isOpen && toggle(i, e.currentTarget.open) },
            h('summary', null, h('span', { className: 'rn-grow' }, s.name), h('span', { className: 'rn-dim tabular-nums' }, num(s.lines.length))),
            isOpen && h('div', { className: 'rn-log-lines' },
              cut && h('button', { type: 'button', className: 'link text-[12px] px-[76px] py-1', onClick: () => setFull((f) => ({ ...f, [i]: true })) },
                `Show the ${num(s.lines.length - STEP_LINES)} earlier lines`),
              (cut ? s.lines.slice(-STEP_LINES) : s.lines).map(line)));
        }),
    ));
}

const LOG_FILTERS = [{ key: 'fail', label: 'Failed' }, { key: '', label: 'All' }];

/** Recent finished jobs; one opens with its log. */
function LogsPage({ api, ui }) {
  const [status, setStatus] = useState('fail');
  const [range, setRange] = useState('1d');
  const [open, setOpen] = useState(null);
  const p = new URLSearchParams({ view: 'jobs', range, limit: '50' });
  if (status) p.set('status', status);
  const list = useGet(api, `/v1/runners/runs?${p}`);
  if (unconfigured(list.err)) return h(NotSetUp, { ui });
  const rows = (list.data?.rows || []).filter((r) => r.kind === 'job');
  return h('div', { className: 'rn-page' },
    h('div', { className: 'rn-row' },
      h(ui.Segmented, { ariaLabel: 'Jobs', value: status, onChange: setStatus, options: LOG_FILTERS }),
      h('span', { className: 'rn-hint rn-hide-sm' }, 'Read from GitHub when opened, for as long as GitHub keeps them.'),
      h('div', { className: 'rn-push' }, h(ui.Segmented, { ariaLabel: 'Range', value: range, onChange: setRange, options: RANGES.map((r) => ({ key: r, label: r })) })),
    ),
    list.err ? h(Failed, { err: list.err })
      : !list.data ? h(Table, { heads: [['']] }, ui.SkelRows([{ w: 14 }, { w: 260 }, { w: 60 }, { w: 50, num: true }], 6))
      : rows.length === 0 ? h('div', { className: 'frame py-10' }, h(ui.EmptyState, {
          art: ui.EaArt?.layers?.(),
          title: status === 'fail' ? 'No failed jobs' : 'No jobs',
          hint: status === 'fail' ? 'Nothing failed in this time range. Show all jobs, or widen it.' : 'Nothing ran in this time range: widen it.',
        }))
      : h(Table, { heads: [[''], ['Job'], ['Repository'], ['Branch', 'rn-hide-sm'], ['Finished', 'text-right rn-hide-sm'], ['Duration', 'text-right']] },
          rows.map((r) => h('tr', { key: r.id, className: 'cursor-pointer', onClick: () => setOpen(r) },
            td('', Glyph(r.state)),
            td('rn-grow', r.workflow && h('span', { className: 'rn-dim' }, r.workflow + ' › '), h('span', { className: 'text-zinc-200' }, r.name)),
            td('', Tag(short(r.repo))), td('rn-hide-sm', r.branch ? Tag(r.branch) : '—'),
            td('rn-n rn-dim rn-hide-sm', ago(r.completed_at || r.created_at)), td('rn-n', dur(r.duration_ms))))),
    open && h(ui.Drawer, { title: open.name, subtitle: `${open.repo}${open.workflow ? ` · ${open.workflow}` : ''}`, onClose: () => setOpen(null), width: '880px' },
      h(JobLog, { api, ui, job: open })),
  );
}

// ── charts (drawn at the container's width, so text never scales) ──────────

function useWidth() {
  const ref = useRef(null);
  const [w, setW] = useState(600);
  useEffect(() => {
    if (!ref.current || typeof ResizeObserver === 'undefined') return;
    const o = new ResizeObserver(([e]) => setW(Math.max(200, Math.floor(e.contentRect.width))));
    o.observe(ref.current);
    return () => o.disconnect();
  }, []);
  return [ref, w];
}
const nice = (m) => { const p = Math.pow(10, Math.floor(Math.log10(m || 1))); return Math.ceil((m / p) * 2) / 2 * p; };
const H = 200, L = 52, R = 8, T = 8, B = 22;

function Frame({ w, max, fmtY, children }) {
  const ih = H - T - B;
  return h('svg', { width: w, height: H, viewBox: `0 0 ${w} ${H}` },
    ...[0, 0.25, 0.5, 0.75, 1].map((f) => {
      const y = T + ih - f * ih;
      return h('g', { key: f }, h('line', { x1: L, x2: w - R, y1: y, y2: y, className: 'grid' }),
        h('text', { x: L - 8, y: y + 3, textAnchor: 'end' }, fmtY(max * f)));
    }),
    children);
}

const DOT = { ok: 'fill-zinc-400', fail: 'b-err', cancelled: 'fill-zinc-600', running: 'b-arch' };

function Scatter({ summary, label }) {
  const [ref, w] = useWidth();
  if (!summary) return h('div', { ref, className: 'rn-plot' });
  const from = Date.parse(summary.from), to = Date.parse(summary.to), span = Math.max(1, to - from);
  const cap = Math.max(60_000, summary.p99_ms || 0);
  const max = nice(cap);
  const iw = w - L - R, ih = H - T - B;
  const ticks = Math.max(2, Math.floor(iw / 110));
  return h('div', { ref, className: 'rn-plot', role: 'img', 'aria-label': `${summary.total} plotted by ${label}${summary.sampled ? ', successes sampled' : ''}` },
    h(Frame, { w, max, fmtY: dur },
      ...summary.points.map(([t, ms, state, id], i) => h('circle', {
        key: i, cx: L + ((t - from) / span) * iw, cy: T + ih - (Math.min(ms, max) / max) * ih, r: state === 'fail' ? 3 : 2.5,
        className: DOT[state] || 'fill-zinc-500', style: DOT[state]?.startsWith('b-') ? { fill: 'currentColor' } : undefined,
        opacity: state === 'ok' ? 0.7 : 1,
      })),
      ...Array.from({ length: ticks + 1 }, (_, i) => {
        const t = from + (span * i) / ticks, d = new Date(t);
        return h('text', { key: 't' + i, x: L + (iw * i) / ticks, y: H - 6, textAnchor: i === 0 ? 'start' : i === ticks ? 'end' : 'middle' },
          span > 2 * DAY ? d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }));
      }),
    ));
}

function Bars({ stacks, xl, fmtY }) {
  const [ref, w] = useWidth();
  const max = nice(Math.max(1, ...stacks.map((s) => s.reduce((a, x) => a + x[0], 0))));
  const iw = w - L - R, ih = H - T - B, bw = iw / Math.max(1, stacks.length);
  const every = Math.ceil(stacks.length / Math.max(2, Math.floor(iw / 70)));
  return h('div', { ref, className: 'rn-plot' }, h(Frame, { w, max, fmtY },
    ...stacks.flatMap((s, i) => { let y = T + ih; return s.map(([v, cls], k) => { const hh = (v / max) * ih; y -= hh;
      return h('rect', { key: `${i}.${k}`, x: L + i * bw + bw * 0.15, y, width: bw * 0.7, height: Math.max(0, hh), className: cls, style: cls.startsWith('b-') ? { fill: 'currentColor' } : undefined }); }); }),
    ...stacks.map((_, i) => i % every === 0 ? h('text', { key: 'x' + i, x: L + i * bw + bw / 2, y: H - 6, textAnchor: 'middle' }, xl(i)) : null)));
}

function Lines({ series, xl, fmtY }) {
  const [ref, w] = useWidth();
  const n = series[0]?.[0].length || 0;
  const max = nice(Math.max(1, ...series.flatMap((s) => s[0].filter((v) => v != null))));
  const iw = w - L - R, ih = H - T - B, x = (i) => L + ((i + 0.5) * iw) / Math.max(1, n);
  const every = Math.ceil(n / Math.max(2, Math.floor(iw / 70)));
  // A bucket with no data breaks the line rather than drawing it down to zero.
  const paths = (v) => { const out = []; let cur = []; v.forEach((y, i) => { if (y == null) { if (cur.length) out.push(cur); cur = []; } else cur.push(`${x(i)},${T + ih - (y / max) * ih}`); }); if (cur.length) out.push(cur); return out; };
  return h('div', { ref, className: 'rn-plot' }, h(Frame, { w, max, fmtY },
    ...series.flatMap(([v, cls, dash], si) => paths(v).map((pts, k) => pts.length === 1
      ? h('circle', { key: `${si}.${k}`, cx: pts[0].split(',')[0], cy: pts[0].split(',')[1], r: 2, className: cls, style: { fill: 'currentColor' } })
      : h('polyline', { key: `${si}.${k}`, fill: 'none', className: cls, style: { stroke: 'currentColor' }, strokeWidth: 1.5, strokeDasharray: dash ? '4 3' : undefined, points: pts.join(' ') }))),
    ...Array.from({ length: n }, (_, i) => i % every === 0 ? h('text', { key: 'x' + i, x: x(i), y: H - 6, textAnchor: 'middle' }, xl(i)) : null)));
}

// ── live ───────────────────────────────────────────────────────────────────

const LIVE = new Set(['creating', 'booting', 'idle', 'busy', 'reaping']);

/** A runner VM a shell can open on: live and past its create (it has a sandbox). */
export const canShell = (state, sandboxId) => !!sandboxId && ['booting', 'idle', 'busy'].includes(state);
const ShellBtn = (ui, onClick) => h('button', { type: 'button', className: 'rn-chip', onClick: (e) => { e.stopPropagation(); onClick(); }, title: 'Open a root shell in this runner VM' },
  ui.Ico?.shell?.(), 'Shell');

/**
 * A debug shell in a runner VM: the sandbox terminal, on the sandbox the
 * runner API names (only the org's live runner VMs; the terminal checks the
 * caller again). A VM held after its failed job shows until when, and can be
 * let go.
 */
function ShellDrawer({ api, ui, sandboxId, onClose }) {
  const t = useGet(api, `/v1/runners/vms/${encodeURIComponent(sandboxId)}/shell`);
  const [released, setReleased] = useState(false);
  const release = () => api.del(`/v1/runners/vms/${encodeURIComponent(sandboxId)}/hold`).then(() => { setReleased(true); ui.toast?.success?.('Released: the VM goes on the next pass'); }).catch(() => {});
  const v = t.data;
  const holding = v?.hold_until && !released && Date.parse(v.hold_until) > Date.now();
  return h(ui.Drawer, {
    title: 'Debug shell', subtitle: v ? `${v.runner_name} · ${v.repo}` : sandboxId, onClose, width: '760px', flush: true,
    actions: holding ? h('button', { type: 'button', className: 'btn-secondary', onClick: release }, 'Release VM') : null,
  },
    t.err ? h('div', { className: 'p-4' }, h(Failed, { err: t.err }))
      : !v ? h('div', { className: 'rn-hint p-4' }, 'loading…')
      : h('div', { className: 'flex flex-col', style: { height: 'min(70vh, 560px)' } },
          h('div', { className: 'rn-hint px-3 py-2' }, 'Root on the job\'s VM. The job runs as ', h('code', null, 'runner'), ' in ', h('code', null, '/home/runner/work'), '.',
            holding ? ` Held until ${new Date(v.hold_until).toLocaleTimeString()}.` : ''),
          ui.TerminalPane ? h('div', { className: 'flex-1 min-h-0' }, h(ui.TerminalPane, { sandbox: { id: v.sandbox_id, api_url: v.api_url } }))
            : h('div', { className: 'rn-hint p-4' }, 'The terminal is not available here.')));
}

function LivePage({ api, ui }) {
  const [tick, setTick] = useState(0);
  const [shell, setShell] = useState(null);
  useEffect(() => { const t = setInterval(() => setTick((x) => x + 1), 10_000); return () => clearInterval(t); }, []);
  const vms = useGet(api, '/v1/runners/vms', [tick]);
  const fails = useGet(api, '/v1/runners/spawn-failures', [tick]);
  if (unconfigured(vms.err)) return h(NotSetUp, { ui });
  if (vms.err) return h(Failed, { err: vms.err });
  const all = vms.data?.vms || [];
  const live = all.filter((v) => LIVE.has(v.state)), past = all.filter((v) => !LIVE.has(v.state));
  const now = Date.now();
  const busy = live.filter((v) => v.state === 'busy').length;
  const byState = (st) => live.filter((v) => v.state === st).length;
  return h('div', { className: 'rn-page' },
    vms.data && live.length > 0 && h(Card, { title: 'Slots', meta: `${live.length} live VM${live.length === 1 ? '' : 's'}` },
      h('div', { className: 'rn-slots' }, live.map((v) => h('i', { key: v.runner_name, className: 'rn-sq st-' + v.state, title: `${v.runner_name} · ${G[v.state]?.[1] || v.state} · ${labelShort(v.label)}` }))),
      h('div', { className: 'rn-legend' }, [['busy', 'running a job'], ['booting', 'booting'], ['idle', 'idle'], ['reaping', 'stopping']].map(([st, t]) =>
        h('span', { key: st }, h('i', { className: 'rn-sq st-' + st }), t, h('b', null, byState(st)))))),
    h('div', { className: 'rn-row' }, h('div', { className: 'rn-h2' }, 'Running now'),
      vms.data && h('span', { className: 'rn-hint' }, `${busy} running a job · ${live.length - busy} starting or idle`)),
    !vms.data ? h(Table, { heads: [['']] }, ui.SkelRows([{ w: 14 }, { w: 90 }, { w: 80 }, { w: 200 }, { w: 50, num: true }], 3))
      : live.length === 0 ? h('div', { className: 'frame py-8' }, h(ui.EmptyState, { title: 'No runner VMs right now', hint: 'A runner VM shows here while it starts, runs a job or waits for one.' }))
      : h(Table, { heads: [[''], ['Label'], ['Repository', 'rn-hide-sm'], ['Runner'], ['Job', 'text-right rn-hide-sm'], ['Up', 'text-right'], ['', 'text-right']] },
          live.map((v) => h('tr', { key: v.runner_name },
            td('', Glyph(v.state)), td('', Tag(labelShort(v.label))), td('rn-hide-sm', Tag(short(v.repo))),
            td('rn-grow', h('code', { className: 'text-[12px] text-zinc-300' }, v.runner_name), ' ', h('span', { className: 'rn-dim' }, G[v.state]?.[1] || v.state),
              v.hold_until && Date.parse(v.hold_until) > now && h('span', { className: 'rn-dim' }, ` · held for debugging until ${new Date(v.hold_until).toLocaleTimeString()}`)),
            td('rn-n rn-dim rn-hide-sm', v.job_id ?? '—'), td('rn-n', dur(now - Date.parse(v.created_at))),
            td('rn-n', canShell(v.state, v.sandbox_id) && ShellBtn(ui, () => setShell(v.sandbox_id)))))),
    shell && h(ShellDrawer, { api, ui, sandboxId: shell, onClose: () => setShell(null) }),
    fails.data?.failures?.length > 0 && h(React.Fragment, null,
      h('div', { className: 'rn-row' }, h('div', { className: 'rn-h2' }, 'Could not start'), h('span', { className: 'rn-hint' }, 'last 24 hours')),
      h(Table, { heads: [[''], ['Label'], ['Repository', 'rn-hide-sm'], ['Why'], ['When', 'text-right']] },
        fails.data.failures.slice(0, 20).map((f) => h('tr', { key: f.id },
          td('', Glyph('fail')), td('', Tag(labelShort(f.label))), td('rn-hide-sm', Tag(short(f.repo))),
          td('rn-grow rn-dim', h('span', { title: f.reason }, f.reason)), td('rn-n rn-dim', ago(f.failed_at)))))),
    past.length > 0 && h(React.Fragment, null,
      h('div', { className: 'rn-h2' }, 'Recently finished'),
      h(Table, { heads: [[''], ['Label'], ['Repository', 'rn-hide-sm'], ['Why it ended'], ['Lasted', 'text-right'], ['Ended', 'text-right rn-hide-sm']] },
        past.slice(0, 20).map((v) => h('tr', { key: v.runner_name },
          td('', Glyph(v.state)), td('', Tag(labelShort(v.label))), td('rn-hide-sm', Tag(short(v.repo))),
          td('rn-grow rn-dim', v.reason || '—'),
          td('rn-n', v.finished_at ? dur(Date.parse(v.finished_at) - Date.parse(v.created_at)) : '—'),
          td('rn-n rn-dim rn-hide-sm', ago(v.finished_at)))))),
  );
}

// ── labels ─────────────────────────────────────────────────────────────────

const OS = [['2404', 'Ubuntu 24.04'], ['2204', 'Ubuntu 22.04'], ['2404-arm', '24.04 arm64'], ['2204-arm', '22.04 arm64']];

function LabelsPage({ api, ui }) {
  const [os, setOs] = useState('2404');
  const cat = useGet(api, '/v1/runners/labels');
  if (cat.err) return h(Failed, { err: cat.err });
  const rows = (cat.data?.labels || []).filter((l) => l.label.endsWith(`-ubuntu-${os}`));
  const reasons = [...new Set(rows.map((l) => l.unavailable_reason).filter(Boolean))];
  return h('div', { className: 'rn-page' },
    h('div', { className: 'rn-row' },
      h(ui.Segmented, { ariaLabel: 'Image', value: os, onChange: setOs, options: OS.map(([key, label]) => ({ key, label })) }),
      h('span', { className: 'rn-hint rn-push rn-hide-sm' }, 'Use a label as the ', h('code', null, 'runs-on'), ' value of a job.')),
    !cat.data ? h(Table, { heads: [['']] }, ui.SkelRows([{ w: 60 }, { w: 40 }, { w: 220 }, { w: 50, num: true }], 5))
      : h(Table, { heads: [['Machine'], ['Memory', 'text-right rn-hide-sm'], ['Disk', 'text-right rn-hide-md'], ['Label'], ['Per minute', 'text-right'], ['vs hosted', 'text-right rn-hide-md'], ['Jobs, 7d', 'text-right rn-hide-sm'], ['Queue p50', 'text-right rn-hide-sm']] },
          rows.map((l) => h('tr', { key: l.label, className: l.available ? '' : 'rn-dim', title: l.unavailable_reason || undefined },
            td('', h('span', { className: l.available ? 'text-zinc-200' : '' }, `${l.vcpu} vCPU`)),
            td('rn-n rn-hide-sm', `${l.memory_gb} GB`), td('rn-n rn-hide-md', `${l.disk_gb} GB`),
            td('', h('span', { className: 'inline-flex items-center gap-2' }, h('code', { className: 'text-[12px]' }, l.label), ui.CopyButton && h(ui.CopyButton, { value: l.label }))),
            td('rn-n', h('span', { title: cat.data.billing_note || undefined }, '$' + l.price_per_minute_usd.toFixed(4))),
            td('rn-n rn-hide-md', h('span', { title: 'GitHub-hosted: $' + l.hosted_price_per_minute_usd.toFixed(3) + ' a minute' }, `${Math.round((1 - l.price_per_minute_usd / l.hosted_price_per_minute_usd) * 100)}% less`)),
            td('rn-n rn-hide-sm', l.jobs_7d ? num(l.jobs_7d) : '—'), td('rn-n rn-hide-sm', dur(l.queue_p50_ms))))),
    reasons.length > 0 && h('div', { className: 'rn-hint' }, 'Dimmed labels wait in the queue: ', reasons.join('; '), '.'),
  );
}

// ── repositories ───────────────────────────────────────────────────────────

function ReposPage({ api, ui, canManage, linked }) {
  const [tick, setTick] = useState(0);
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState('');
  const repos = useGet(api, '/v1/runners/repos', [tick, linked]);
  const insts = useGet(api, '/v1/runners/installations', [tick, linked]);
  if (unconfigured(repos.err)) return h(NotSetUp, { ui });
  if (repos.err) return h(Failed, { err: repos.err });
  const connect = () => { setBusy('connect'); api.post('/v1/runners/installations/start').then((r) => { window.location.href = r.url; }).catch(() => setBusy('')); };
  const sync = () => { setBusy('sync'); api.post('/v1/runners/repos/sync').then((r) => {
    if (r.errors?.length) ui.toast.error(`GitHub did not answer for ${r.errors.length} installation(s)`);
    setTick((x) => x + 1);
  }).catch(() => {}).finally(() => setBusy('')); };
  const patch = (r, body) => { setBusy(r.full_name); api.patch(`/v1/runners/repos/${r.full_name}`, body).then(() => setTick((x) => x + 1)).catch(() => {}).finally(() => setBusy('')); };
  const toggle = (r) => patch(r, { enabled: !r.enabled });
  const all = repos.data?.repos || [];
  const shown = all.filter((r) => r.full_name.toLowerCase().includes(q.trim().toLowerCase()));
  const accounts = (insts.data?.installations || []);
  const ConnectBtn = (label) => h('button', { type: 'button', className: 'btn-primary', disabled: !canManage || busy === 'connect', onClick: connect,
    title: canManage ? undefined : 'Only an org owner or admin can connect GitHub' }, busy === 'connect' ? 'Opening GitHub…' : label);
  if (repos.data && !all.length && !accounts.length) {
    return h('div', { className: 'frame py-12' }, h(ui.EmptyState, {
      art: ui.EaArt?.layers?.(),
      title: 'Connect GitHub to run jobs on Platinum',
      hint: 'Install the runner GitHub App on an account you administer, then choose its repositories.',
      action: ConnectBtn('Connect GitHub'),
    }));
  }
  return h('div', { className: 'rn-page' },
    h('div', { className: 'rn-row' },
      h(ui.SearchInput, { value: q, onChange: setQ, placeholder: 'Filter repositories', className: 'flex-1 min-w-[180px] max-w-[320px]' }),
      repos.data && h('span', { className: 'rn-hint' }, `${all.filter((r) => r.enabled).length} of ${all.length} enabled`),
      accounts.length > 0 && h('span', { className: 'rn-hint rn-hide-sm' }, '· ' + accounts.map((a) => a.account_login + (a.suspended_at ? ' (suspended)' : '')).join(', ')),
      h('div', { className: 'rn-push flex gap-2' },
        h('button', { type: 'button', className: 'btn-secondary', disabled: !canManage || busy === 'sync', onClick: sync }, busy === 'sync' ? 'Syncing…' : 'Sync'),
        ConnectBtn('Add repositories on GitHub')),
    ),
    !repos.data ? h(Table, { heads: [['']] }, ui.SkelRows([{ w: 200 }, { w: 50 }, { w: 40, num: true }, { w: 30, num: true }], 4))
      : shown.length === 0 ? h('div', { className: 'frame py-8' }, h(ui.EmptyState, { title: `No repository matches “${q}”` }))
      : h(Table, { heads: [['Repository'], ['Visibility', 'rn-hide-sm'], ['Jobs, 7d', 'text-right'], ['Last job', 'text-right rn-hide-sm'], ['Sticky disk', 'text-right rn-hide-sm'], ['Hold failed', 'text-right rn-hide-md'], ['Enabled', 'text-right']] },
          shown.map((r) => h('tr', { key: r.full_name, className: r.installation_id === null ? 'rn-dim' : '' },
            td('rn-grow', h('span', { className: r.installation_id === null ? '' : 'text-zinc-200' }, r.full_name),
              r.installation_id === null && h('span', { className: 'rn-dim' }, ' · no longer granted')),
            td('rn-dim rn-hide-sm', r.private ? 'Private' : 'Public'),
            td('rn-n' + (r.jobs_7d ? '' : ' rn-dim'), num(r.jobs_7d || 0)),
            td('rn-n rn-dim rn-hide-sm', ago(r.last_job_at)),
            td('rn-n rn-hide-sm', h('button', {
              type: 'button', className: 'rn-switch', role: 'switch', 'aria-checked': !!r.sticky_disk, 'aria-label': `Sticky disk for ${r.full_name}`,
              title: `Jobs of ${r.full_name} find /mnt/sticky as the last successful job left it`,
              disabled: !canManage || busy === r.full_name, onClick: () => patch(r, { sticky_disk: !r.sticky_disk }),
            })),
            td('rn-n rn-hide-md', h('select', {
              className: 'bg-transparent text-[12px] text-zinc-300 border border-zinc-800 h-[26px] px-1', 'aria-label': `Keep a failed job's VM of ${r.full_name} for a debug shell`,
              value: r.debug_hold_minutes || 0, disabled: !canManage || busy === r.full_name,
              onChange: (e) => patch(r, { debug_hold_minutes: Number(e.target.value) }),
            }, HOLDS.map(([m, t]) => h('option', { key: m, value: m }, t)))),
            td('rn-n', h('button', {
              type: 'button', className: 'rn-switch', role: 'switch', 'aria-checked': r.enabled, 'aria-label': `Run ${r.full_name} on Platinum`,
              disabled: !canManage || busy === r.full_name || (r.installation_id === null && !r.enabled), onClick: () => toggle(r),
            }))))),
    shown.some((r) => r.enabled && !r.jobs_7d) && h('div', { className: 'rn-hint' },
      'An enabled repository with no jobs this week still runs elsewhere: point its jobs at a label from Labels.'),
  );
}

// ── sticky disks ───────────────────────────────────────────────────────────

const HOLDS = [[0, 'Off'], [15, '15 min'], [30, '30 min'], [60, '1 hour']];
const COPY_STATE = { forking: 'forking', leased: 'in a job', current: 'current version', discarding: 'deleting', discarded: 'discarded' };

function StickyPage({ api, ui, canManage }) {
  const [tick, setTick] = useState(0);
  const s = useGet(api, '/v1/runners/sticky', [tick]);
  if (unconfigured(s.err)) return h(NotSetUp, { ui });
  if (s.err) return h(Failed, { err: s.err });
  const del = async (d) => {
    const go = () => api.del(`/v1/runners/sticky/disks/${d.id}`).then(() => setTick((x) => x + 1));
    if (ui.confirm) await ui.confirm({ title: `Delete the sticky disk of ${d.repo}?`, body: 'Its next job starts with an empty disk.', confirmLabel: 'Delete', danger: true, action: go });
    else await go().catch(() => {});
  };
  const disks = s.data?.disks || [], copies = s.data?.copies || [];
  return h('div', { className: 'rn-page' },
    h('div', { className: 'rn-hint' }, 'Turn one on per repository in Repositories. Every job mounts its own copy at ', h('code', null, s.data?.mount_path || '/mnt/sticky'),
      '; a successful job\'s copy becomes the next version, the last to finish winning. Failed jobs and pull requests of public repositories never write it.'),
    !s.data ? h(Table, { heads: [['']] }, ui.SkelRows([{ w: 200 }, { w: 60 }, { w: 60, num: true }], 3))
      : disks.length === 0 ? h('div', { className: 'frame py-8' }, h(ui.EmptyState, { title: 'No sticky disks yet', hint: 'A repository with a sticky disk gets one at its first job.' }))
      : h(Table, { heads: [['Repository'], ['Versions', 'text-right'], ['Last version', 'text-right rn-hide-sm'], ['Last used', 'text-right'], ['', 'text-right']] },
          disks.map((d) => h('tr', { key: d.id },
            td('rn-grow', h('span', { className: 'text-zinc-200' }, d.repo), d.key !== 'default' && h('span', { className: 'rn-dim' }, ` · ${d.key}`)),
            td('rn-n', num(d.generation)), td('rn-n rn-dim rn-hide-sm', d.committed_at ? ago(d.committed_at) : 'none yet'), td('rn-n rn-dim', ago(d.last_used_at)),
            td('rn-n', canManage && h('button', { type: 'button', className: 'rn-chip', onClick: () => del(d), title: 'Delete: the next job starts cold' }, ui.Ico?.trash?.(), 'Delete'))))),
    copies.length > 0 && h(React.Fragment, null,
      h('div', { className: 'rn-h2' }, 'Recent job copies'),
      h(Table, { heads: [['Repository'], ['Runner', 'rn-hide-sm'], ['State'], ['Why', 'rn-hide-md'], ['When', 'text-right']] },
        copies.slice(0, 20).map((c) => h('tr', { key: c.id },
          td('', Tag(short(c.repo))), td('rn-hide-sm', h('code', { className: 'text-[12px]' }, c.runner_name)),
          td('', COPY_STATE[c.state] || c.state), td('rn-grow rn-dim rn-hide-md', c.reason || '—'), td('rn-n rn-dim', ago(c.created_at)))))),
  );
}

// ── performance ────────────────────────────────────────────────────────────

function PerformancePage({ api, ui }) {
  const [range, setRange] = useState('7d');
  const [mode, setMode] = useState('runs');
  const p = useGet(api, `/v1/runners/performance?range=${range}`);
  if (unconfigured(p.err)) return h(NotSetUp, { ui });
  if (p.err) return h(Failed, { err: p.err });
  const d = p.data;
  const xl = (i) => {
    if (!d) return '';
    const t = new Date(Date.parse(d.start) + i * d.bucket_ms);
    return range === '1d' ? t.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : t.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  };
  const rate = (t) => (t.ok + t.failed ? t.ok / (t.ok + t.failed) : null);
  const stat = (k, v, delta) => h('div', { className: 'rn-stat' }, h('div', { className: 'k' }, k),
    h('div', { className: 'v' }, v, delta && h('span', { className: 'd' }, delta)));
  const c = d?.current, pv = d?.previous;
  return h('div', { className: 'rn-page' },
    h('div', { className: 'rn-row' },
      h(ui.Segmented, { ariaLabel: 'Range', value: range, onChange: setRange, options: ['1d', '7d', '30d'].map((r) => ({ key: r, label: r })) }),
      h('span', { className: 'rn-hint rn-push' }, `Against the previous ${range === '1d' ? 'day' : range === '7d' ? '7 days' : '30 days'}`)),
    !d ? h('div', { className: 'frame rn-hint px-4 py-6' }, 'loading…') : h(React.Fragment, null,
      h('div', { className: 'frame rn-stats' },
        stat('Runs', num(c.runs), change(c.runs, pv.runs)),
        stat('Success rate', rate(c) == null ? '—' : pct(rate(c)),
          rate(c) != null && rate(pv) != null ? `${(rate(c) - rate(pv)) * 100 >= 0 ? '+' : '−'}${Math.abs((rate(c) - rate(pv)) * 100).toFixed(1)} pts` : null),
        stat('Queue p50', dur(c.queue_p50_ms), change(c.queue_p50_ms, pv.queue_p50_ms)),
        stat('Queue p90', dur(c.queue_p90_ms), change(c.queue_p90_ms, pv.queue_p90_ms)),
        stat('Duration p50', dur(c.duration_p50_ms), change(c.duration_p50_ms, pv.duration_p50_ms))),
      h('div', { className: 'frame rn-chart' },
        h('div', { className: 'rn-row' },
          h(ui.Segmented, { ariaLabel: 'Chart', value: mode, onChange: setMode, options: [{ key: 'runs', label: 'Runs' }, { key: 'queue', label: 'Queue' }, { key: 'duration', label: 'Duration' }] }),
          h('div', { className: 'rn-legend' }, ...(mode === 'runs'
            ? [['Success', 'bg-zinc-400'], ['Cancelled', 'bg-zinc-700'], ['Failed', 'bg-red-400']]
            : [['p50', 'bg-zinc-200'], ['p90', 'bg-zinc-600']]).map(([n, cls]) => h('span', { key: n }, h('i', { className: cls }), n))),
          h('span', { className: 'rn-hint rn-push rn-hide-sm' }, range === '1d' ? 'per hour' : 'per day')),
        mode === 'runs'
          ? h(Bars, { stacks: d.buckets.map((b) => [[b.ok, 'fill-zinc-400'], [b.cancelled, 'fill-zinc-700'], [b.failed, 'b-err']]), xl, fmtY: num })
          : h(Lines, {
              series: [[d.buckets.map((b) => mode === 'queue' ? b.queue_p90_ms : b.duration_p90_ms), 'text-zinc-600', true],
                [d.buckets.map((b) => mode === 'queue' ? b.queue_p50_ms : b.duration_p50_ms), 'text-zinc-200']], xl, fmtY: dur,
            })),
      h('div', { className: 'rn-h2' }, 'Slowest workflows'),
      d.workflows.length === 0 ? h('div', { className: 'frame py-8' }, h(ui.EmptyState, { title: 'No finished runs in this range' }))
        : h(Table, { heads: [['Workflow'], ['Repository'], ['Runs', 'text-right'], ['p50', 'text-right'], ['p95', 'text-right rn-hide-sm'], ['Change', 'text-right'], ['Failed', 'text-right rn-hide-sm']] },
            d.workflows.map((w) => h('tr', { key: w.repo + '\n' + w.workflow },
              td('', h('span', { className: 'text-zinc-200' }, w.workflow)), td('', Tag(short(w.repo))),
              td('rn-n', num(w.runs)), td('rn-n', dur(w.p50_ms)), td('rn-n rn-dim rn-hide-sm', dur(w.p95_ms)),
              td('rn-n ' + (w.change != null && w.change >= 0.2 ? 'b-stop' : 'rn-dim'), w.change == null ? '—' : (w.change >= 0.2 ? '↑ ' : '') + change(w.p50_ms, w.previous_p50_ms)),
              td('rn-n rn-hide-sm', w.runs ? Math.round((w.failed / w.runs) * 100) + '%' : '—')))),
    ),
  );
}

// ── shared: job pages, prices, state colours ───────────────────────────────

const MORE_CSS = `
.rn-kpis { border: 1px solid var(--color-zinc-800); display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); }
.rn-kpi { padding: 14px 16px 13px; border-left: 1px solid var(--color-zinc-900); min-width: 0; }
.rn-kpi:first-child { border-left: 0; }
.rn-kpi .k { display: flex; align-items: center; gap: 7px; font-size: 10px; letter-spacing: .12em; text-transform: uppercase; color: var(--color-zinc-500); }
.rn-kpi .k svg { width: 13px; height: 13px; }
.rn-kpi .v { font: 500 24px/1.25 var(--font-mono); font-variant-numeric: tabular-nums; margin-top: 6px; color: var(--color-zinc-100); }
.rn-kpi .v.hi { color: var(--color-brand-400); }
.rn-kpi .s { font-size: 11.5px; color: var(--color-zinc-500); margin-top: 2px; font-variant-numeric: tabular-nums; }
@media (max-width: 860px) { .rn-kpi { border-left: 0; border-top: 1px solid var(--color-zinc-900); } .rn-kpi:first-child { border-top: 0; } }
.rn-grid2 { display: grid; grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr); gap: 16px; }
@media (max-width: 1100px) { .rn-grid2 { grid-template-columns: minmax(0, 1fr); } }
.rn-card { border: 1px solid var(--color-zinc-800); min-width: 0; }
.rn-card-h { display: flex; align-items: center; gap: 10px; padding: 10px 14px; border-bottom: 1px solid var(--color-zinc-900); }
.rn-card-h .t { font: 500 11px var(--font-mono); letter-spacing: .12em; text-transform: uppercase; color: var(--color-zinc-400); }
.rn-card-h .m { margin-left: auto; font-size: 11.5px; color: var(--color-zinc-500); }
.rn-card-b { padding: 14px; }
.rn-wall { display: flex; flex-wrap: wrap; gap: 3px; }
.rn-sq { width: 11px; height: 11px; display: block; transition: transform .1s; }
.rn-sq:hover { transform: scale(1.5); position: relative; z-index: 1; }
.st-ok { background: var(--rn-ok); } .st-fail { background: var(--rn-fail); } .st-running { background: var(--rn-run); animation: rn-blink 1.6s ease-in-out infinite; }
.st-queued { background: transparent; box-shadow: inset 0 0 0 1px var(--rn-queue); } .st-cancelled { background: var(--color-zinc-700); }
.st-busy { background: var(--rn-run); } .st-booting, .st-creating { background: transparent; box-shadow: inset 0 0 0 1px var(--rn-run); } .st-idle { background: var(--color-zinc-600); } .st-reaping { background: var(--color-zinc-800); }
@keyframes rn-blink { 50% { opacity: .35; } }
@media (prefers-reduced-motion: reduce) { .st-running { animation: none; } }
.rn-page, .rn-start { --rn-ok: var(--color-zinc-500); --rn-fail: #f87171; --rn-run: var(--color-brand-500); --rn-queue: #fbbf24; }
.pt-light .rn-page, .pt-light .rn-start { --rn-fail: #dc2626; --rn-queue: #d97706; }
.rn-legend { display: flex; gap: 14px; flex-wrap: wrap; margin-top: 12px; font: 11px var(--font-mono); color: var(--color-zinc-500); }
.rn-legend span { display: inline-flex; align-items: center; gap: 6px; } .rn-legend b { color: var(--color-zinc-300); font-weight: 500; }
.rn-legend .rn-sq { width: 9px; height: 9px; }
.rn-thru { display: flex; align-items: flex-end; gap: 3px; height: 132px; }
.rn-thru > div { flex: 1; display: flex; flex-direction: column-reverse; min-width: 0; }
.rn-thru i { display: block; } .rn-thru .ok { background: var(--color-zinc-400); } .rn-thru .fail { background: var(--rn-fail); } .rn-thru .oth { background: var(--rn-run); }
.rn-thru > div:last-child .ok { background: var(--color-zinc-200); }
.rn-axis { display: flex; justify-content: space-between; margin-top: 6px; font: 10px var(--font-mono); color: var(--color-zinc-600); }
.rn-bars { display: flex; flex-direction: column; }
.rn-bar-row { display: grid; grid-template-columns: minmax(0, 1.2fr) minmax(0, 2fr) 76px 76px; gap: 12px; align-items: center; padding: 8px 14px; border-top: 1px solid var(--color-zinc-900); font-size: 12.5px; }
.rn-bar-row:first-child { border-top: 0; }
.rn-bar-row .n { text-align: right; font-variant-numeric: tabular-nums; color: var(--color-zinc-300); }
.rn-bar-row .n.dim { color: var(--color-zinc-500); }
.rn-bar-row .track { height: 6px; background: var(--color-zinc-900); }
.rn-bar-row .fill { height: 100%; background: var(--color-zinc-300); }
.rn-mig { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 16px; }
@media (max-width: 1100px) { .rn-mig { grid-template-columns: minmax(0, 1fr); } }
.rn-code { width: 100%; min-height: 420px; resize: vertical; background: var(--color-zinc-950); border: 0; outline: 0; padding: 12px 14px; font: 12.5px/1.7 var(--font-mono); color: var(--color-zinc-300); white-space: pre; tab-size: 2; }
.rn-diff { font: 12.5px/1.7 var(--font-mono); padding: 12px 0; min-height: 420px; overflow-x: auto; white-space: pre; }
.rn-diff div { padding: 0 14px; color: var(--color-zinc-500); }
.rn-diff .ch { background: color-mix(in srgb, var(--color-brand-500) 14%, transparent); color: var(--color-zinc-100); box-shadow: inset 2px 0 0 var(--color-brand-500); }
.rn-diff .sk { background: color-mix(in srgb, #fbbf24 10%, transparent); color: var(--color-zinc-300); box-shadow: inset 2px 0 0 #fbbf24; }
.rn-note { display: flex; gap: 10px; align-items: flex-start; font-size: 12.5px; color: var(--color-zinc-400); }
.rn-note .ic { color: var(--color-zinc-500); display: inline-flex; margin-top: 1px; }
.rn-slots { display: flex; flex-wrap: wrap; gap: 4px; }
.rn-slots .rn-sq { width: 14px; height: 14px; }
`;

const STATE_NAME = { ok: 'succeeded', fail: 'failed', running: 'running', queued: 'queued', cancelled: 'cancelled' };

/** GET `path` now and every `ms` while the tab is visible; the server adds things up, the page only draws them. */
function usePoll(api, path, ms) {
  const [s, set] = useState({ data: null, err: null });
  useEffect(() => {
    let off = false;
    const load = () => api.get(path, { quiet: true }).then((data) => !off && set({ data, err: null })).catch((err) => !off && set((x) => ({ ...x, err })));
    load();
    const t = setInterval(() => { if (!document.hidden) load(); }, ms);
    return () => { off = true; clearInterval(t); };
  }, [api, path, ms]);
  return s;
}
const usd = (n) => n == null ? '—' : '$' + (n >= 100 ? Math.round(n).toLocaleString('en-US') : n.toFixed(2));

function Kpi({ ui, icon, k, v, s, hi }) {
  return h('div', { className: 'rn-kpi' },
    h('div', { className: 'k' }, icon && ui.Ico[icon]?.(), k),
    h('div', { className: 'v' + (hi ? ' hi' : '') }, v ?? '—'),
    s && h('div', { className: 's' }, s));
}
function Card({ title, meta, children, flush }) {
  return h('section', { className: 'rn-card' },
    h('div', { className: 'rn-card-h' }, h('span', { className: 't' }, title), meta && h('span', { className: 'm' }, meta)),
    flush ? children : h('div', { className: 'rn-card-b' }, children));
}

// ── overview ───────────────────────────────────────────────────────────────

const WALL = 200;   // one page of the jobs list: the wall and the recent table, never more

function OverviewPage({ api, ui }) {
  const o = usePoll(api, '/v1/runners/overview', 15_000);
  const recent = usePoll(api, `/v1/runners/runs?view=jobs&range=1d&limit=${WALL}`, 15_000);
  if (o.err) return h(Failed, { err: o.err });
  const d = o.data, rows = recent.data?.rows || [];
  const jobs = d?.jobs, total = jobs ? jobs.ok + jobs.fail + jobs.cancelled + jobs.running + jobs.queued : null;
  const shown = rows.reduce((m, j) => { m[j.state] = (m[j.state] || 0) + 1; return m; }, {});
  return h('div', { className: 'rn-page' },
    h('div', { className: 'rn-kpis' },
      h(Kpi, { ui, icon: 'rows', k: 'Jobs · 24h', v: d ? num(total) : null, s: jobs && `✓ ${num(jobs.ok)} ok · ✕ ${num(jobs.fail)} failed · ${num(jobs.running + jobs.queued)} in flight` }),
      h(Kpi, { ui, icon: 'timer', k: 'Queue p50 · 24h', v: d ? dur(d.queue_p50_ms) : null, s: 'job queued → VM picked it up' }),
      h(Kpi, { ui, icon: 'cpu', k: 'Median boot · 24h', v: d ? dur(d.boot_p50_ms) : null, s: 'VM requested → runner ready' }),
      h(Kpi, { ui, icon: 'wallet', k: 'Saved vs GitHub · 7d', v: d ? usd(d.saved_7d.saved_usd) : null, hi: true, s: d && `${usd(d.saved_7d.cost_usd)} here, ${usd(d.saved_7d.hosted_usd)} hosted` })),
    h('div', { className: 'rn-grid2' },
      h(Card, { title: 'Fleet wall', meta: recent.data && `last ${rows.length} jobs · newest first` },
        !recent.data ? h('div', { className: 'rn-hint' }, 'Loading…') : rows.length === 0 ? h('div', { className: 'rn-hint' }, 'No jobs in the last 24 hours.')
          : h(React.Fragment, null,
            h('div', { className: 'rn-wall', role: 'list' }, rows.map((j) => h('button', {
              key: j.id, type: 'button', role: 'listitem', className: 'rn-sq st-' + j.state, onClick: () => goRunners('runs'),
              title: `${short(j.repo)} · ${j.name} · ${STATE_NAME[j.state] || j.state} · ${dur(j.duration_ms)} · ${ago(j.created_at)}`,
              'aria-label': `${j.repo} ${j.name} ${STATE_NAME[j.state] || j.state}`,
            }))),
            h('div', { className: 'rn-legend' }, ['ok', 'fail', 'running', 'queued', 'cancelled'].map((st) =>
              h('span', { key: st }, h('i', { className: 'rn-sq st-' + st }), STATE_NAME[st], h('b', null, shown[st] || 0)))))),
      h(Card, { title: 'Throughput · 24h', meta: d && `${num(total)} jobs` }, d ? h(Throughput, { hourly: d.hourly }) : h('div', { className: 'rn-hint' }, 'Loading…'))),
    h(Card, { title: 'Recent jobs', flush: true, meta: h('button', { type: 'button', className: 'hover:text-zinc-200', onClick: () => goRunners('runs') }, 'All runs →') },
      !recent.data ? null : h('table', { className: 'w-full data-table' },
        h('thead', { className: 'text-zinc-500' }, h('tr', null, th('', ''), th('', 'Job'), th('rn-hide-sm', 'Repository'), th('rn-hide-md', 'Machine'), th('rn-hide-sm', 'Author'), th('text-right', 'Started'), th('text-right', 'Duration'))),
        h('tbody', { className: 'divide-y divide-zinc-900' }, rows.slice(0, 10).map((j) => h('tr', { key: j.id },
          td('', Glyph(j.state)),
          td('rn-grow', h('span', { className: 'text-zinc-200' }, j.name), h('span', { className: 'rn-dim' }, ' · ' + j.workflow)),
          td('rn-hide-sm', Tag(short(j.repo))), td('rn-hide-md', Tag(labelShort(j.label))),
          td('rn-dim rn-hide-sm', j.actor || '—'), td('rn-n rn-dim', ago(j.created_at)),
          td('rn-n', j.state === 'queued' ? '—' : dur(j.duration_ms))))))),
  );
}

function Throughput({ hourly }) {
  const max = Math.max(1, ...hourly.map((x) => x.ok + x.fail + x.other));
  const total = hourly.reduce((s, x) => s + x.ok + x.fail + x.other, 0);
  return h(React.Fragment, null,
    h('div', { className: 'rn-thru', role: 'img', 'aria-label': `${total} jobs in 24 hours, at most ${max} in an hour` },
      hourly.map((x) => h('div', { key: x.t, title: `${new Date(x.t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })} · ${x.ok} ok · ${x.fail} failed${x.other ? ` · ${x.other} other` : ''}` },
        h('i', { className: 'ok', style: { height: (x.ok / max) * 132 } }),
        h('i', { className: 'fail', style: { height: (x.fail / max) * 132 } }),
        h('i', { className: 'oth', style: { height: (x.other / max) * 132 } })))),
    h('div', { className: 'rn-axis' }, h('span', null, '−24h'), h('span', null, '−12h'), h('span', null, 'now')));
}

// ── usage ──────────────────────────────────────────────────────────────────

function UsagePage({ api, ui }) {
  const u = usePoll(api, '/v1/runners/usage?range=7d', 300_000);
  if (u.err) return h(Failed, { err: u.err });
  if (!u.data) return h('div', { className: 'rn-hint' }, 'Loading…');
  const { total: c, buckets: days, by_repo, by_label } = u.data;
  const maxDay = Math.max(1e-9, ...days.map((d) => d.hosted_usd));
  const Breakdown = (title, rows, key, fmt) => {
    const top = Math.max(1e-9, ...rows.map((r) => r.cost_usd));
    return h(Card, { title, flush: true, meta: 'minutes · cost' },
      h('div', { className: 'rn-bars' }, rows.map((r) => h('div', { key: r[key], className: 'rn-bar-row' },
        h('span', { className: 'truncate text-zinc-300' }, fmt(r[key])),
        h('span', { className: 'track' }, h('span', { className: 'fill', style: { display: 'block', width: `${(r.cost_usd / top) * 100}%` } })),
        h('span', { className: 'n dim' }, num(r.minutes)),
        h('span', { className: 'n' }, usd(r.cost_usd))))));
  };
  return h('div', { className: 'rn-page' },
    h('div', { className: 'rn-kpis' },
      h(Kpi, { ui, icon: 'timer', k: 'Job minutes · 7d', v: num(c.minutes), s: `${num(c.jobs)} jobs` }),
      h(Kpi, { ui, icon: 'receipt', k: 'On Platinum', v: usd(c.cost_usd), s: 'per-second job time at list price' }),
      h(Kpi, { ui, icon: 'github', k: 'Same minutes on GitHub', v: usd(c.hosted_usd), s: 'GitHub-hosted list price' }),
      h(Kpi, { ui, icon: 'wallet', k: 'Saved', v: usd(c.saved_usd), hi: true, s: c.hosted_usd ? `${Math.round((c.saved_usd / c.hosted_usd) * 100)}% less` : null })),
    h(Card, { title: 'By day', meta: h('span', { className: 'rn-legend', style: { margin: 0 } }, h('span', null, h('i', { className: 'rn-sq', style: { background: 'var(--color-zinc-300)' } }), 'Platinum'), h('span', null, h('i', { className: 'rn-sq', style: { background: 'var(--color-zinc-800)' } }), 'GitHub-hosted')) },
      h('div', { className: 'rn-thru', style: { height: 150, gap: 14 } }, days.map((d) => h('div', { key: d.t, style: { flexDirection: 'row', alignItems: 'flex-end', gap: 3 }, title: `${new Date(d.t).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })} · ${usd(d.cost_usd)} here · ${usd(d.hosted_usd)} hosted` },
        h('i', { style: { flex: 1, height: (d.cost_usd / maxDay) * 150, background: 'var(--color-zinc-300)' } }),
        h('i', { style: { flex: 1, height: (d.hosted_usd / maxDay) * 150, background: 'var(--color-zinc-800)' } })))),
      h('div', { className: 'rn-axis' }, days.map((d) => h('span', { key: d.t }, new Date(d.t).toLocaleDateString(undefined, { weekday: 'short' }))))),
    h('div', { className: 'rn-grid2' },
      Breakdown('By repository', by_repo, 'repo', short),
      Breakdown('By machine', by_label, 'label', labelShort)),
    h('div', { className: 'rn-note' }, h('span', { className: 'ic' }, ui.Ico.receipt()), 'An estimate from finished job time at the prices on Machines.'),
  );
}

// ── migrate ────────────────────────────────────────────────────────────────

const SAMPLE_WORKFLOW = `name: CI
on: [push, pull_request]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm ci && npm test
  build:
    runs-on: ubuntu-22.04
    steps:
      - run: make build
  e2e:
    runs-on: ubuntu-latest-8-cores
    steps:
      - run: npm run e2e
  arm:
    runs-on: ubuntu-24.04-arm
    steps:
      - run: make build-arm
  mac:
    runs-on: macos-latest
    steps:
      - run: xcodebuild
`;
const SIZES = [2, 4, 8, 16, 32];
const fit = (n) => SIZES.find((s) => s >= n) || 32;

/** One runs-on value to its Platinum label, or why it stays. */
export function convertRunsOn(v, vcpu) {
  const m = /^vulcan-(.+)$/.exec(v);
  if (m) return { to: 'platinum-' + m[1] };
  if (/^platinum-/.test(v)) return { same: true };
  if (/^(macos|windows)/.test(v)) return { why: `no ${v.startsWith('macos') ? 'macOS' : 'Windows'} runners on Platinum; it stays on GitHub` };
  const cores = /^ubuntu-(?:latest|24\.04|22\.04)-(\d+)-cores?$/.exec(v);
  if (cores) return { to: `platinum-${fit(Number(cores[1]))}vcpu-ubuntu-${v.includes('22.04') ? '2204' : '2404'}` };
  const os = { 'ubuntu-latest': '2404', 'ubuntu-24.04': '2404', 'ubuntu-22.04': '2204', 'ubuntu-24.04-arm': '2404-arm', 'ubuntu-22.04-arm': '2204-arm' }[v];
  if (os) return { to: `platinum-${vcpu}vcpu-ubuntu-${os}` };
  if (v.startsWith('${{')) return { why: 'an expression; set the matrix value instead' };
  return { why: 'not a GitHub-hosted label this page knows' };
}
export function convertWorkflow(yaml, vcpu) {
  const changes = [], skipped = [];
  const lines = yaml.split('\n').map((line, i) => {
    const m = /^(\s*runs-on:\s*)(['"]?)([^'"\s#]+)\2(\s*(#.*)?)$/.exec(line);
    if (!m) return line;
    const r = convertRunsOn(m[3], vcpu);
    if (r.to) { changes.push({ line: i, from: m[3], to: r.to }); return m[1] + m[2] + r.to + m[2] + m[4]; }
    if (r.why) skipped.push({ line: i, value: m[3], why: r.why });
    return line;
  });
  return { yaml: lines.join('\n'), changes, skipped };
}

function MigratePage({ ui, setup }) {
  const [yaml, setYaml] = useState(SAMPLE_WORKFLOW);
  const [vcpu, setVcpu] = useState(4);
  const res = useMemo(() => convertWorkflow(yaml, vcpu), [yaml, vcpu]);
  const changed = new Set(res.changes.map((c) => c.line)), skipped = new Map(res.skipped.map((s) => [s.line, s]));
  const prompt = `In every workflow under .github/workflows, change runs-on from GitHub-hosted Ubuntu labels to Platinum runners: ubuntu-latest and ubuntu-24.04 become platinum-${vcpu}vcpu-ubuntu-2404, ubuntu-22.04 becomes platinum-${vcpu}vcpu-ubuntu-2204, ubuntu-*-arm becomes the matching -arm label, and ubuntu-latest-N-cores becomes platinum-Nvcpu-ubuntu-2404. Leave macOS and Windows jobs alone. Open one pull request.`;
  return h('div', { className: 'rn-page' },
    h('div', { className: 'rn-row' },
      h('span', { className: 'rn-hint' }, 'Default machine'),
      h(ui.Segmented, { ariaLabel: 'Default machine', value: String(vcpu), onChange: (v) => setVcpu(Number(v)), options: SIZES.map((s) => ({ key: String(s), label: `${s} vCPU` })) }),
      h('span', { className: 'rn-hint rn-push' }, `${res.changes.length} job${res.changes.length === 1 ? '' : 's'} move · ${res.skipped.length} stay`)),
    h('div', { className: 'rn-mig' },
      h(Card, { title: 'Your workflow', flush: true, meta: 'paste .github/workflows/*.yml' },
        h('textarea', { className: 'rn-code', value: yaml, spellCheck: false, onChange: (e) => setYaml(e.target.value), 'aria-label': 'Workflow YAML' })),
      h(Card, { title: 'On Platinum', flush: true, meta: ui.CopyButton && h(ui.CopyButton, { value: res.yaml, label: 'copy yaml' }) },
        h('div', { className: 'rn-diff' }, res.yaml.split('\n').map((l, i) => h('div', {
          key: i, className: changed.has(i) ? 'ch' : skipped.has(i) ? 'sk' : '', title: skipped.get(i)?.why,
        }, l || ' '))))),
    res.skipped.length > 0 && h('div', { className: 'rn-note' }, h('span', { className: 'ic' }, ui.Ico.flag()),
      h('div', null, res.skipped.map((s) => h('div', { key: s.line }, h('code', null, s.value), ' — ', s.why)))),
    h(Card, { title: 'Or hand it to your coding agent', meta: ui.CopyButton && h(ui.CopyButton, { value: prompt, label: 'copy prompt' }) },
      h('div', { className: 'text-[12.5px] text-zinc-400 leading-relaxed' }, prompt)),
  );
}
