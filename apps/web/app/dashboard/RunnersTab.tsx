// @ts-nocheck — React.createElement port matching the dashboard's untyped
// style (see page.tsx header). Strict types come in the redesign pass.
'use client';


// ── Runners: GitHub Actions jobs on Platinum runner VMs ─────────────────────
// Reads /v1/runners: run history (list, summary, facets, one run), the
// controller's runner VMs and spawn failures, the label catalog with 7-day
// use, the org's repositories, performance, usage by month, each job's CPU
// and memory with a right-sizing hint, and a finished job's log. Shown when
// Runners is switched on (runners.enabled) and the deployment has a runner
// GitHub App (me.features.runnersEnabled).
//
// The rail: Run history, Logs | Analytics (Performance, Usage), Rightsize |
// Runners (Live, Labels), Cache (Sticky disks) | Migrate a repository,
// Settings (Repositories, Billing), and how many jobs run now. Analytics ›
// Tests shows once the org collects test reports and has any; the Cache tab
// stays hidden until the deployment reports a cache for the org. A live runner VM opens a
// debug shell (the sandbox terminal, ui.TerminalPane) from Live and from a
// run's drawer.
//
// GitHub's install redirect lands back on the dashboard with installation_id,
// code, state and setup_action in the query string; the tab relays them to
// POST /v1/runners/installations/callback once, then drops them from the URL.

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Frame } from '@/components/ui/data';
import { Alert as UiAlert } from '@/components/ui/feedback';
import { ToneBadge } from '@/components/tone-badge';
import { PlatinumSelect } from '@/components/platinum-select';
import { Switch } from '@/components/base/switch';
import { TimeRangePicker } from '@/components/time-range-picker';
import { AddIcon } from '@/components/add-icon';

const h = React.createElement as any;

// Only what the dashboard's own classes do not cover: the sub-tab row, the
// stat strip, the charts and the switch. Colours come from the zinc scale and
// the badge tones, which flip under .pt-light.
const CSS = `
.rn-tabs { display: flex; border-bottom: 1px solid var(--color-zinc-800); overflow-x: auto; scrollbar-width: none; margin-bottom: 20px; }
.rn-tabs::-webkit-scrollbar { display: none; }
.rn-tab { height: 36px; padding: 0 12px; white-space: nowrap; font-size: 13px; color: var(--color-zinc-500); }
.rn-tab:hover { color: var(--color-zinc-300); }
.rn-tab.on { color: var(--color-zinc-100); box-shadow: inset 0 -1px 0 currentColor; }
.rn-page { display: flex; flex-direction: column; gap: 16px; min-width: 0; }
.rn-page .data-table td, .rn-page .data-table th { white-space: nowrap; }
@media (max-width: 1280px) { .rn-hide-md { display: none; } }
.rn-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.rn-row .rn-push { margin-left: auto; }
.rn-h2 { font: 500 14px/1.4 var(--font-sans); color: var(--color-zinc-200); margin: 0; }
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
.rn-stat .k { font-size: 12px; color: var(--color-zinc-500); }
.rn-stat .v { font: 500 22px/1.3 var(--font-mono); font-variant-numeric: tabular-nums; margin-top: 4px; color: var(--color-zinc-100); }
.rn-stat .d { font-size: 11px; color: var(--color-zinc-500); margin-left: 8px; font-weight: 400; }
.rn-chart { padding: 12px 12px 6px; display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.rn-plot { width: 100%; height: 200px; }
.rn-plot svg { display: block; }
.rn-plot text { font: 400 10px var(--font-mono); fill: var(--color-zinc-500); }
.rn-plot .grid { stroke: var(--color-zinc-900); }
.rn-legend { display: flex; gap: 14px; font-size: 11px; color: var(--color-zinc-500); flex-wrap: wrap; }
.rn-legend i { display: inline-block; width: 8px; height: 8px; margin-right: 6px; }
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
/** The glyph alone, for a control whose own text already names the state (the status filters). */
const Mark = (s) => { const [g, , tone] = G[s] || ['·', '', 'b-mut']; return h('span', { className: `rn-g ${tone}`, 'aria-hidden': 'true' }, g); };
const Glyph = (s) => {
  const [g, title, tone] = G[s] || ['·', s, 'b-mut'];
  return h('span', { className: `rn-g ${tone} ${s === 'running' || s === 'busy' ? 'running' : ''}`, title, 'aria-label': title }, g);
};
const Tag = (s) => h('span', { className: 'rn-tag' }, s);
/** A run's or job's state as a word on the shared badge, the way the rest of the dashboard shows state. */
const StateBadge = (s) => { const [, title, tone] = G[s] || ['·', s, 'b-mut']; return h(ToneBadge, { cls: tone }, title); };
/** The quiet second line of a row: facts joined by thin separators, each kept whole. */
const Meta = (...parts) => h('div', { className: 'rh-meta' }, ...parts.filter(Boolean).flatMap((p, i) => (i ? [h('span', { key: 's' + i, className: 'sep', 'aria-hidden': 'true' }, '/'), p] : [p])));
const td = (cls, ...kids) => h('td', { className: cls }, ...kids);
const th = (cls, label) => h('th', { className: cls, scope: 'col' }, label);

function Table({ heads, children, flush }) {
  const table = h('table', { className: 'w-full data-table' },
    h('thead', { className: 'text-zinc-500' }, h('tr', null, ...heads.map(([label, cls], i) => h('th', { key: i, className: cls || '', scope: 'col' }, label)))),
    h('tbody', { className: 'divide-y divide-zinc-900' }, children));
  return flush ? h('div', { className: 'overflow-x-auto' }, table) : h(Frame, { className: 'overflow-x-auto' }, table);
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

// ── sections: Runners' pages, nested under its row in the sidebar ──────────
//
// The sidebar lists these under Runners (RunnersSubnav); the page body follows
// the selected section. Both read one module store, so they never disagree.
// A slot is a link to one page, or a group of pages shown as tabs over each of
// them (the sidebar links to the group's first visible tab). A tab with nothing
// behind it yet is hidden, and a group with no visible tab is hidden with it.

const RAIL = [
  [['link', 'runs', 'Run history', 'history'], ['link', 'logs', 'Logs', 'logs']],
  [['tabs', 'analytics', 'Analytics', 'chart'], ['link', 'rightsize', 'Rightsize', 'ruler']],
  [['tabs', 'runners', 'Machines', 'server'], ['tabs', 'cache', 'Cache', 'database']],
];
const TABS = {
  analytics: [['performance', 'Performance'], ['usage', 'Usage'], ['tests', 'Tests']],
  runners: [['live', 'Live'], ['labels', 'Labels']],
  cache: [['cache', 'Cache'], ['sticky', 'Sticky disks']],
  settings: [['repositories', 'Repositories'], ['billing', 'Billing']],
};
const GROUP_NAME = { analytics: 'Analytics', runners: 'Machines', cache: 'Cache', settings: 'Settings' };
/** Pages with no rail entry of their own, and the rail item they light. */
const PARENT = { resources: 'rightsize', start: null, migrate: null };
const SECTION_KEYS = [
  ...RAIL.flat().filter(([kind]) => kind === 'link').map(([, k]) => k),
  ...Object.values(TABS).flat().map(([k]) => k), ...Object.keys(PARENT),
];
/** Sections of older builds, and where each one lives now. */
const MOVED = { overview: 'runs', machines: 'labels', performance: 'performance' };
const groupOf = (k) => Object.keys(TABS).find((g) => TABS[g].some(([t]) => t === k)) || null;

/**
 * Whether a tab has anything behind it for this org. Tests: collection on and
 * a test recorded (GET /v1/runners/tests/settings). Cache: only once the
 * deployment says the org has one (setup.cache; nothing reports it yet).
 * Sticky disks: once a repository turns one on.
 */
export const tabShown = (k, setup) =>
  k === 'tests' ? !!setup?.tests : k === 'cache' ? !!setup?.cache : k === 'sticky' ? !!setup?.sticky : true;
const shownTabs = (g, setup) => TABS[g].filter(([k]) => tabShown(k, setup));

const store = { section: null, job: null, setup: null, subs: new Set() };
const emit = () => store.subs.forEach((f) => f({ ...store }));
function useStore() {
  const [s, set] = useState(() => ({ ...store }));
  useEffect(() => { store.subs.add(set); return () => { store.subs.delete(set); }; }, []);
  return s;
}
/** Open a section; `job` names the job a Resources page is about. */
export function goRunners(k, { job = null } = {}) {
  store.section = k;
  store.job = job;
  try { localStorage.setItem('pt.runners.page', k === 'resources' ? 'rightsize' : k); } catch {}
  emit();
  if (typeof window !== 'undefined') window.scrollTo?.(0, 0);
}
const savedSection = () => {
  try {
    const p = localStorage.getItem('pt.runners.page');
    const k = MOVED[p] || p;
    return SECTION_KEYS.includes(k) ? k : null;
  } catch { return null; }
};
const copiedKey = 'pt.runners.snippet-copied';
const wasCopied = () => { try { return localStorage.getItem(copiedKey) === '1'; } catch { return false; } };

// The sidebar and the page both keep this fresh: one request in flight, and
// nothing new within 3 s of the last answer, however many of them ask.
let setupInFlight = null, setupAt = 0;
/** Where this org stands: GitHub linked, repositories on, the snippet copied, a first job seen, and what runs now. */
function loadSetup(api, { force = false } = {}) {
  if (setupInFlight) return setupInFlight;
  if (!force && store.setup && Date.now() - setupAt < 3000) return Promise.resolve(store.setup);
  setupInFlight = fetchSetup(api).finally(() => { setupInFlight = null; setupAt = Date.now(); });
  return setupInFlight;
}
async function fetchSetup(api) {
  const [insts, repos, runs, ov, tests] = await Promise.all([
    api.get('/v1/runners/installations', { quiet: true }).catch(() => null),
    api.get('/v1/runners/repos', { quiet: true }).catch(() => null),
    api.get('/v1/runners/runs?limit=1&range=7d', { quiet: true }).catch(() => null),
    // Jobs by state over the last day, added up by the control plane (cached 30 s there).
    api.get('/v1/runners/overview', { quiet: true }).catch(() => null),
    // Test analytics: collection on, and whether any test was recorded.
    api.get('/v1/runners/tests/settings', { quiet: true }).catch(() => null),
  ]);
  const accounts = insts?.installations || [];
  const repoList = repos?.repos || [];
  const firstJob = !!runs && runs.empty !== 'never';
  const s = {
    accounts, repos: repoList, firstJob,
    connected: accounts.length > 0 || firstJob,
    reposOn: repoList.filter((r) => r.enabled).length,
    copied: wasCopied() || firstJob,
    running: ov?.jobs?.running || 0,
    queued: ov?.jobs?.queued || 0,
    sticky: repoList.some((r) => r.sticky_disk),
    tests: !!tests?.collect && !!tests?.has_results,
    cache: false,
  };
  s.done = [s.connected, s.reposOn > 0 || firstJob, s.copied, firstJob].filter(Boolean).length;
  s.complete = firstJob;
  store.setup = s;
  if (!s.connected) store.section = 'start';   // nothing to show until GitHub is connected
  else if (store.section == null) {
    const saved = savedSection();
    store.section = !s.complete ? 'start' : !saved || saved === 'start' ? 'runs' : saved;
  } else if (s.complete && store.section === 'start') store.section = 'runs';   // the first job just landed, or another org
  // A tab that is hidden now (Sticky disks with every disk turned off) falls back to its group's first.
  const g = groupOf(store.section);
  if (g && !tabShown(store.section, s)) store.section = shownTabs(g, s)[0]?.[0] || 'runs';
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

/** The live line under the Runners pages: how many jobs run or wait now. */
export function liveLine(running, queued) {
  if (!running && !queued) return 'Nothing running';
  const parts = [];
  if (running) parts.push(`${running} ${running === 1 ? 'job' : 'jobs'} running`);
  if (queued) parts.push(running ? `${queued} queued` : `${queued} ${queued === 1 ? 'job' : 'jobs'} queued`);
  return parts.join(' · ');
}

/**
 * Runners' pages, nested under the Runners row of the dashboard sidebar (shell.tsx renders it when the row is open).
 * The same links the page body follows: one module store, so the sidebar and the page never disagree. Picking one
 * from another tab opens Runners first (onOpen). Highlights only while Runners is the open tab (`active`).
 */
export function RunnersSubnav({ api, active, onOpen }) {
  const s = useSetup(api, { poll: 15_000 });
  const setup = s.setup;
  const cur = PARENT[s.section] !== undefined ? PARENT[s.section] : s.section;
  const curGroup = groupOf(cur);
  const go = (k) => { onOpen?.(); goRunners(k); };
  const row = (key, label, on, onClick, meta) => h('li', { key },
    h('button', { type: 'button', className: 'dx-rail-subitem', onClick, 'aria-current': active && on ? 'page' : undefined },
      h('span', { className: 'dx-rail-label' }, label), meta && h('span', { className: 'dx-rail-meta' }, meta)));
  const slot = ([kind, k, label]) => {
    if (kind === 'link') return row(k, label, cur === k, () => go(k));
    const tabs = shownTabs(k, setup);
    return tabs.length ? row(k, label, curGroup === k, () => go(tabs[0][0])) : null;
  };
  // Nothing until the org's setup is known. Guessing "connected" drew every page for a moment, then cut the list
  // to "Get started" for an org with no GitHub linked (owner report 12-07).
  if (!setup) return null;
  const running = setup.running || 0, queued = setup.queued || 0;
  const connected = setup.connected;
  return h('ul', { className: 'dx-rail-sub', 'aria-label': 'Runners' },
    !setup.complete && row('start', 'Get started', s.section === 'start', () => go('start'), `${setup.done}/4`),
    connected && RAIL.flat().map(slot),
    connected && row('settings', 'Settings', curGroup === 'settings', () => go('repositories')),
    connected && row('migrate', 'Migrate a repository', s.section === 'migrate', () => go('migrate')),
    connected && (running || queued) ? h('li', { className: 'dx-rail-subnote', role: 'status' }, liveLine(running, queued)) : null,
  );
}

// ── the tab ────────────────────────────────────────────────────────────────

/** Each page's title and one line under it (only where the line says something the page does not show). */
const PAGE = {
  start: [''], runs: ['Run history'], migrate: ['Migrate a repository', 'Change one line per job. Paste a workflow to convert it.'],
  logs: ['Logs'],
  rightsize: ['Rightsize', 'The machine each job should ask for, from the CPU and memory its runs used.'],
  resources: ['Rightsize'],
  performance: [null], usage: [null], tests: [null],
  live: [null, 'One fresh VM per job, deleted when the job ends.'], labels: [null, 'Every machine a job can ask for in runs-on.'],
  cache: [null], sticky: [null, 'A disk per repository, as its last successful default-branch job left it.'],
  repositories: [null], billing: [null],
};

/**
 * The head of every Runners page: the title (the group's name on a tab page) with the page's own controls on its
 * right, one line under it, and the group's tabs. Pages render it themselves, so a range or a primary action sits
 * on the title row instead of a toolbar of its own.
 */
function Head({ page, title, desc, actions }) {
  const group = groupOf(page);
  const tabs = group ? shownTabs(group, store.setup) : [];
  const [t, d] = PAGE[page] || [];
  const name = title ?? (group ? GROUP_NAME[group] : t);
  const line = desc === undefined ? d : desc;
  return h('header', { className: 'rn-ph' },
    h('div', { className: 'rn-ph-row' },
      h('div', { className: 'rn-ph-t' }, h('h1', null, name), line && h('p', null, line)),
      actions && h('div', { className: 'rn-ph-a' }, actions)),
    tabs.length > 1 && h('nav', { className: 'rn-tabs', 'aria-label': GROUP_NAME[group], onKeyDown: (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      const i = tabs.findIndex(([k]) => k === page);
      const n = tabs[(i + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length][0];
      e.preventDefault();
      goRunners(n);
      requestAnimationFrame(() => e.currentTarget?.querySelector?.(`[data-k="${n}"]`)?.focus());
    } },
      tabs.map(([k, label]) => h('button', {
        key: k, type: 'button', 'data-k': k, className: 'rn-tab' + (k === page ? ' on' : ''), 'aria-current': k === page ? 'page' : undefined,
        tabIndex: k === page ? 0 : -1, onClick: () => goRunners(k),
      }, label))));
}

export function RunnersTab({ api, me, ui }) {
  const s = useStore();
  const page = s.section;
  useSetup(api, { poll: page === 'start' ? 5000 : 30_000 });
  const [linked, setLinked] = useState(0);
  useInstallCallback(api, ui, () => { goRunners(s.setup?.complete ? 'repositories' : 'start'); setLinked((n) => n + 1); loadSetup(api, { force: true }); });
  const canManage = me?.role === 'admin' || me?.orgRole === 'owner' || me?.orgRole === 'admin';
  const props = { api, ui, canManage, linked, me, setup: s.setup };
  if (!page) return h('div', null, h('style', null, CSS), h(Table, { heads: [['']] }, ui.SkelRows([{ w: 200 }, { w: 80 }], 4)));
  const Page = {
    start: StartPage, runs: RunHistoryPage, logs: LogsPage, rightsize: RightsizePage, resources: RightsizePage,
    performance: PerformancePage, usage: UsagePage, tests: TestsPage, live: LivePage, labels: LabelsPage, sticky: StickyPage,
    repositories: ReposPage, billing: BillingPage, migrate: MigratePage,
  }[page];
  return h('div', { key: page + (s.job || '') },
    h('style', null, CSS + START_CSS + MORE_CSS + LOG_CSS + HIST_CSS + PAGE_CSS),
    Page ? h(Page, { ...props, job: s.job }) : null,
  );
}

// A rack of three VM slabs, the top one lit: the Runners piece in the
// dashboard's voxel family (EaArt).
const rackArt = (ui, maxH = 118) => {
  const cells = [];
  for (let l = 0; l < 3; l++) for (let x = 0; x < 3; x++) for (let y = 0; y < 2; y++) cells.push({ x, y, l, p: l === 2 ? 1 : 0 });
  return ui.eaVoxelSvg ? ui.eaVoxelSvg(cells, maxH) : ui.EaArt?.layers?.();
};

// ── get started: the first-day flow ────────────────────────────────────────

const START_CSS = `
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
.rn-gh:hover { background: var(--color-zinc-50); } .rn-gh:disabled { opacity: .5; cursor: not-allowed; }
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
            h('span', { className: 'rn-push' }, h(Switch, { checked: !!r.enabled, 'aria-label': `Run ${r.full_name} on Platinum`, disabled: !canManage || busy === r.full_name, onCheckedChange: () => toggle(r) }))))))),
      Step(3, s3, h(React.Fragment, null, Ico.cpu(), 'Point a workflow at Platinum'), s3 && !setup.firstJob && labelShort(label),
        h(React.Fragment, null,
          h('div', { className: 'rn-hint' }, 'Pick a machine and set it as runs-on in a job. Billed per second.'),
          h('div', { className: 'rn-mach' }, labels.map((l) => h('button', {
            key: l.label, type: 'button', className: 'rn-mc' + (label === l.label ? ' sel' : ''), onClick: () => pick(l.label),
          }, h('span', { className: 'top' }, Ico.cpu(), h('span', { className: 'v' }, `${l.vcpu} vCPU`)),
            h('span', { className: 'm' }, `${l.memory_gb} GB RAM`), h('span', { className: 'm' }, `$${l.price_per_minute_usd.toFixed(4)}/min`)))),
          yaml,
          h('div', { className: 'rn-row' },
            h(Button, { type: 'button', variant: 'accent', onClick: markCopied }, 'I added it'),
            h(Button, { type: 'button', variant: 'ghost', size: 'sm', onClick: () => goRunners('migrate') }, 'Convert a whole workflow')))),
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
  return h(Frame, { className: 'text-red-300 text-[13px] px-3 py-2' }, String(err?.message || err));
}

// ── run history ────────────────────────────────────────────────────────────
//
// What ran, how long it took, what failed and why it waited. One title row
// (Workflows · Jobs once workflow runs cover the week, and the time range),
// one filter row, the chart card (status counts, p50 and p90, the plot), the
// list. The control plane adds up the counts and picks the points; the page
// only draws them. Polls every 15 s while the range ends now.

/** Logs keeps a 7-day choice; Run history's presets end at two days, then Custom. */
const RANGES = ['1h', '4h', '12h', '1d', '2d', '7d'];
export const PRESETS = ['1h', '2h', '4h', '12h', '1d', '2d'];
const PRESET_MS = { '1h': HR, '2h': 2 * HR, '4h': 4 * HR, '12h': 12 * HR, '1d': DAY, '2d': 2 * DAY };
/** Run history's presets in the picker: the short spans, then the day ones. Custom ranges go up to 31 days. */
const HIST_RANGES = [
  [{ key: '1h', label: 'Last hour' }, { key: '2h', label: 'Last 2 hours' }, { key: '4h', label: 'Last 4 hours' }, { key: '12h', label: 'Last 12 hours' }],
  [{ key: '1d', label: 'Last 24 hours' }, { key: '2d', label: 'Last 2 days' }],
];
const PRESET_WORDS = { '1h': 'the last hour', '2h': 'the last 2 hours', '4h': 'the last 4 hours', '12h': 'the last 12 hours', '1d': 'the last day', '2d': 'the last 2 days' };
const STATES = ['ok', 'fail', 'cancelled', 'running', 'queued'];
const DIM_LABEL = { repo: 'Repository', workflow: 'Workflow', branch: 'Branch', actor: 'Author', label: 'Label' };
const MAX_SPAN = 31 * DAY;
const HIST_POLL_MS = 15_000;

const HIST_CSS = `
.rd-sum { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 14px; padding-bottom: 14px; border-bottom: 1px solid var(--color-zinc-900); }
.rd-big { font: 500 18px/1 var(--font-mono); color: var(--color-zinc-100); }
.rd-sum .rn-push { margin-left: auto; }
.rh-row td { padding-top: 10px; padding-bottom: 10px; vertical-align: middle; }
.rh-state { width: 1%; white-space: nowrap; }
.rh-title-line { color: var(--color-zinc-100); font-size: 13.5px; line-height: 20px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 640px; }
.rh-why { margin-left: 8px; font-size: 12px; color: var(--color-zinc-500); }
.rh-why.fail { color: var(--ui-danger, #dc2626); }
.rh-meta { display: flex; align-items: center; gap: 6px; margin-top: 2px; font-size: 12px; line-height: 18px; color: var(--color-zinc-500); min-width: 0; overflow: hidden; white-space: nowrap; }
.rh-meta > * { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.rh-meta .sep { color: var(--color-zinc-700); flex: none; }

.rn-sub { margin: -8px 0 16px; color: var(--color-zinc-500); font-size: 13px; }
.rh-title { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 14px; }
.rh-title h1 { font: 500 18px/1.3 var(--font-mono); color: var(--color-zinc-100); margin: 0; }
.rh-title .rn-push { margin-left: auto; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.rh-chip-x { margin-left: 2px; color: var(--color-zinc-500); }
.rh-chip-x:hover { color: var(--color-zinc-100); }
.rh-filters { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.rh-filters select.on { border-color: var(--color-zinc-400); color: var(--color-zinc-100); }
.rc-h { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.rc-stats { margin: 0 0 0 auto; display: flex; gap: 18px; align-items: center; }
.rc-stats > div { display: flex; align-items: baseline; gap: 6px; }
.rc-stats dt { font-size: 12px; color: var(--color-zinc-500); }
.rc-stats dd { margin: 0; font: 500 13px var(--font-mono); color: var(--color-zinc-100); font-variant-numeric: tabular-nums; }
.rc-plot { position: relative; height: 220px; min-width: 0; }
.rc-plot canvas { display: block; width: 100%; height: 100%; touch-action: pan-y; }
.rc-brush { position: absolute; background: color-mix(in srgb, var(--color-brand-500) 14%, transparent); box-shadow: inset 1px 0 0 var(--color-brand-500), inset -1px 0 0 var(--color-brand-500); pointer-events: none; }
.rc-tip { position: absolute; pointer-events: none; z-index: 2; width: 240px; background: var(--color-zinc-950); border: 1px solid var(--color-zinc-700); padding: 6px 8px; font: 11.5px/1.5 var(--font-mono); color: var(--color-zinc-200); }
.rc-tip .m { color: var(--color-zinc-500); }
.rc-tip .r { display: flex; gap: 6px; align-items: center; } .rc-tip .r .n { margin-left: auto; }
.rc-foot { display: flex; align-items: center; gap: 10px; font-size: 11px; color: var(--color-zinc-500); }
.rc-foot .rn-push { margin-left: auto; }
.rn-page { --rc-ok: var(--color-zinc-400); --rc-fail: #f87171; --rc-cancel: var(--color-zinc-600); --rc-run: var(--color-brand-500);
  --rc-grid: var(--color-zinc-900); --rc-text: var(--color-zinc-500); --rc-surface: var(--color-zinc-950); --rc-ref: var(--color-zinc-500); --rc-hi: var(--color-zinc-100); }
.pt-light .rn-page { --rc-fail: #dc2626; }
.rh-start { display: flex; gap: 8px; align-items: center; justify-content: center; flex-wrap: wrap; }
`;

/** One bar of the chart: what started in [t, t + step), by state. */
const BIN_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 180, 360, 720, 1440, 10080].map((m) => m * MIN);
const binTotal = (b) => b.ok + b.fail + b.cancelled + b.running;
/**
 * Counts points into time buckets aligned to local time: the smallest step
 * that gives at most 60 bars, each at least 8 px wide. `okWeight` scales
 * successes back up when the server sent only a sample of them.
 */
export function binRuns(points, from, to, plotW, okWeight = 1) {
  const span = Math.max(1, to - from), most = Math.min(60, Math.max(1, Math.floor(plotW / 8)));
  const step = BIN_STEPS.find((s) => span / s <= most) ?? BIN_STEPS[BIN_STEPS.length - 1];
  const off = new Date(from).getTimezoneOffset() * MIN;
  const first = Math.floor((from - off) / step) * step + off;
  const bins = [];
  for (let t = first; t < to; t += step) bins.push({ t, ok: 0, fail: 0, cancelled: 0, running: 0 });
  for (const [t, , state] of points) {
    const b = t >= from && t <= to ? bins[Math.floor((t - first) / step)] : undefined;
    if (b && state !== 'queued') b[state]++;
  }
  if (okWeight !== 1) for (const b of bins) b.ok = Math.round(b.ok * okWeight);
  return { step, bins };
}
/** The y cap for counts: the first of 2, 4, 6, 8, 10 (x 10^n) at or above max, so the midline is a whole number. */
export function niceCount(max) {
  for (let m = 1; ; m *= 10) for (const f of [2, 4, 6, 8, 10]) if (f * m >= max) return f * m;
}
const S = 1000;
const NICE = [1, 2, 5, 10, 20, 50].map((x) => x * S).concat([1, 2, 5, 10, 20, 50].map((x) => x * MIN), [1, 2, 5, 10, 20, 50].map((x) => x * HR));
/** The duration cap: the first 1-2-5 step at or above max(p99 x 1.15, floor). */
export const niceCap = (p99, floor) => { const want = Math.max((p99 ?? 0) * 1.15, floor); return NICE.find((n) => n >= want) ?? Math.ceil(want / (50 * HR)) * 50 * HR; };
/** "0", "30s", "2.5m", "1h". */
export function axisLabel(ms) {
  if (ms === 0) return '0';
  const f = (x) => (Math.round(x * 10) / 10).toString();
  return ms < MIN ? `${f(ms / S)}s` : ms < HR ? `${f(ms / MIN)}m` : `${f(ms / HR)}h`;
}
const TICK = { '1h': 10 * MIN, '2h': 20 * MIN, '4h': 30 * MIN, '12h': 2 * HR, '1d': 3 * HR, '2d': 6 * HR };
const AUTO_STEPS = [MIN, 5 * MIN, 10 * MIN, 15 * MIN, 30 * MIN, HR, 2 * HR, 3 * HR, 6 * HR, 12 * HR, DAY, 2 * DAY, 7 * DAY];
function xTicks(from, to, preset) {
  const step = preset ? TICK[preset] : AUTO_STEPS.find((s) => (to - from) / s <= 6) ?? AUTO_STEPS[AUTO_STEPS.length - 1];
  const off = new Date(from).getTimezoneOffset() * MIN;
  const out = [];
  for (let t = Math.ceil((from - off) / step) * step + off; t <= to; t += step) out.push(t);
  return out;
}
const hhmm = (t) => { const d = new Date(t); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
const dayLabel = (t) => new Date(t).toLocaleString('en-US', { month: 'short', day: 'numeric' });
const stamp = (t) => `${dayLabel(t)} ${hhmm(t)}`;
/** A datetime-local input's value for epoch ms, in local time. */
const localInput = (t) => { const d = new Date(t - new Date(t).getTimezoneOffset() * MIN); return d.toISOString().slice(0, 16); };

const INSET = { l: 44, r: 8, t: 8 };
const AXIS_H = 20;
const PLOT_STYLES = [['bars', 'Bars'], ['scatter', 'Scatter']];
const usePlotStyle = () => {
  const [style, setStyle] = useState(() => { try { const v = localStorage.getItem('pt.runners.plot'); return v === 'scatter' ? v : 'bars'; } catch { return 'bars'; } });
  return [style, (v) => { setStyle(v); try { localStorage.setItem('pt.runners.plot', v); } catch {} }];
};

/**
 * The plot, on one canvas: bars (how many started in each time bucket,
 * stacked by state, failures on the baseline) or a scatter (one mark per
 * job or run by state, with a dashed p50). Drag across it to zoom into a
 * custom range; click a bar to zoom into its bucket, a point to open its
 * run; double-click goes back to the preset.
 */
function RunChart({ summary, from, to, preset, queue, label, emptyText, style, onOpen, onBrush, onReset }) {
  const wrap = useRef(null), canvas = useRef(null), screen = useRef(new Float32Array(0)), drag = useRef(null);
  const [size, setSize] = useState(null);
  const [hover, setHover] = useState(null);
  const [brush, setBrush] = useState(null);
  useEffect(() => {
    const el = wrap.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setSize({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);
  const points = summary?.points || [];
  const bars = style === 'bars';
  const span = Math.max(1, to - from);
  const plotH = size ? size.h - AXIS_H : 0;
  const plotW = Math.max(1, (size?.w || 0) - INSET.l - INSET.r);
  const binned = useMemo(() => {
    if (!bars || !summary) return null;
    // Above the point limit only some successes are sent, evenly through time: scale them back up.
    const okSent = points.reduce((n, p) => n + (p[2] === 'ok' ? 1 : 0), 0);
    return binRuns(points, from, to, plotW, summary.sampled && okSent ? summary.counts.ok / okSent : 1);
  }, [bars, summary, from, to, plotW]);
  const cap = niceCap(summary?.p99_ms ?? null, queue ? 10 * S : 60 * S);
  const yCap = binned ? niceCount(Math.max(0, ...binned.bins.map(binTotal))) : cap;
  const xOf = (t) => INSET.l + ((t - from) / span) * plotW;
  const yOf = (v) => INSET.t + (1 - Math.min(v, yCap) / yCap) * (plotH - INSET.t);
  const tOf = (x) => from + ((x - INSET.l) / plotW) * span;

  useEffect(() => {
    const c = canvas.current;
    if (!c || !size || !size.w) return;
    const dpr = Math.max(1, Math.round(window.devicePixelRatio || 1));
    c.width = size.w * dpr; c.height = size.h * dpr;
    const g = c.getContext('2d');
    if (!g) return;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, c.width, c.height);
    const css = getComputedStyle(c);
    const v = (n) => css.getPropertyValue(n).trim() || '#888';
    const mono = css.getPropertyValue('--font-mono').trim() || 'monospace';
    const px = (x) => Math.round(x * dpr);
    const W = size.w;
    const grid = [0, yCap / 2, yCap];
    g.fillStyle = v('--rc-grid');
    for (const y of grid) g.fillRect(px(INSET.l), px(yOf(y)), px(W - INSET.r) - px(INSET.l), dpr);
    g.font = `400 ${11 * dpr}px ${mono}`;
    g.fillStyle = v('--rc-text');
    g.textBaseline = 'middle'; g.textAlign = 'right';
    for (const y of grid) g.fillText(bars ? y.toLocaleString('en-US') : axisLabel(y), px(INSET.l - 8), px(yOf(y)) + dpr / 2);
    g.textAlign = 'center'; g.textBaseline = 'alphabetic';
    let prevDay = new Date(from).toDateString();
    const all = xTicks(from, to, preset);
    const every = Math.max(1, Math.ceil(52 / Math.max(1, (plotW * (all.length > 1 ? all[1] - all[0] : span)) / span)));
    for (const t of all.filter((_, i) => i % every === 0)) {
      const d = new Date(t).toDateString();
      const text = d !== prevDay ? dayLabel(t) : hhmm(t);
      prevDay = d;
      const x = xOf(t);
      if (x < INSET.l + 12 || x > W - INSET.r - 12) continue;
      g.fillText(text, px(x), px(plotH + 15));
    }
    if (!points.length) {
      g.font = `400 ${12 * dpr}px ${mono}`;
      g.textBaseline = 'middle';
      const cx = px(INSET.l + plotW / 2), cy = px(INSET.t + (plotH - INSET.t) / 2);
      const tw = Math.ceil(g.measureText(emptyText).width);
      g.fillStyle = v('--rc-surface');
      g.fillRect(cx - tw / 2 - 8 * dpr, cy - 9 * dpr, tw + 16 * dpr, 18 * dpr);
      g.fillStyle = v('--rc-text');
      g.fillText(emptyText, cx, cy);
      screen.current = new Float32Array(0);
      return;
    }
    if (binned) {
      screen.current = new Float32Array(0);
      // Failures on the baseline, where they compare across bars; a state with any runs is at least a pixel tall.
      const stack = [['fail', '--rc-fail'], ['ok', '--rc-ok'], ['cancelled', '--rc-cancel'], ['running', '--rc-run']];
      const unit = ((plotH - INSET.t) / yCap) * dpr;
      binned.bins.forEach((b, i) => {
        if (!binTotal(b)) return;
        const l = xOf(Math.max(b.t, from)), r = xOf(Math.min(b.t + binned.step, to));
        const x = px(l), w = Math.max(dpr, px(r) - x - 2 * dpr);
        g.globalAlpha = hover != null && hover !== i ? 0.5 : 1;
        let y = px(plotH);
        for (const [st, colour] of stack) {
          if (!b[st]) continue;
          const hh = Math.max(dpr, Math.round(b[st] * unit));
          y -= hh;
          g.fillStyle = v(colour);
          g.fillRect(x, y, w, hh);
        }
      });
      g.globalAlpha = 1;
      return;
    }
    const xy = new Float32Array(points.length * 2);
    points.forEach((p, i) => { xy[i * 2] = xOf(p[0]); xy[i * 2 + 1] = yOf(p[1]); });
    screen.current = xy;
    const p50 = queue ? summary?.queue_p50_ms : summary?.p50_ms;
    const p50y = p50 != null && p50 <= cap ? px(yOf(p50)) + 0.5 : null;
    if (p50y != null) {
      g.strokeStyle = v('--rc-ref'); g.lineWidth = dpr; g.setLineDash([3 * dpr, 3 * dpr]);
      g.beginPath(); g.moveTo(px(INSET.l), p50y); g.lineTo(px(W - INSET.r - 26), p50y); g.stroke();
      g.setLineDash([]);
    }
    const draw = (st, fn) => points.forEach((p, i) => { if (p[2] === st) fn(px(xy[i * 2]), px(xy[i * 2 + 1])); });
    g.fillStyle = v('--rc-ok');
    draw('ok', (x, y) => g.fillRect(x - 2 * dpr, y - 2 * dpr, 4 * dpr, 4 * dpr));
    g.fillStyle = v('--rc-cancel');
    draw('cancelled', (x, y) => g.fillRect(x - Math.round(2.5 * dpr), y - Math.round(0.75 * dpr), Math.round(5 * dpr), Math.max(1, Math.round(1.5 * dpr))));
    g.strokeStyle = v('--rc-run'); g.lineWidth = dpr;
    draw('running', (x, y) => g.strokeRect(x - 2.5 * dpr + 0.5, y - 2.5 * dpr + 0.5, 5 * dpr - 1, 5 * dpr - 1));
    g.fillStyle = v('--rc-fail');
    draw('fail', (x, y) => { g.beginPath(); g.moveTo(x, y - 3 * dpr); g.lineTo(x + 3 * dpr, y); g.lineTo(x, y + 3 * dpr); g.lineTo(x - 3 * dpr, y); g.closePath(); g.fill(); });
    if (p50y != null) {
      g.font = `400 ${11 * dpr}px ${mono}`; g.textAlign = 'right'; g.textBaseline = 'middle';
      const tw = Math.ceil(g.measureText('p50').width), right = px(W - INSET.r);
      g.fillStyle = v('--rc-surface'); g.fillRect(right - tw - 3 * dpr, p50y - 7 * dpr, tw + 3 * dpr, 14 * dpr);
      g.fillStyle = v('--rc-text'); g.fillText('p50', right, p50y);
    }
    if (hover != null && hover < points.length) {
      const x = px(xy[hover * 2]), y = px(xy[hover * 2 + 1]);
      g.strokeStyle = v('--rc-hi'); g.lineWidth = dpr;
      g.strokeRect(x - 5 * dpr + 0.5, y - 5 * dpr + 0.5, 10 * dpr - 1, 10 * dpr - 1);
    }
  }, [summary, size, hover, from, to, preset, queue, bars, binned, yCap, cap, emptyText]);

  const nearest = (x, y, within) => {
    const xy = screen.current;
    let best = -1, bd = within * within;
    for (let i = 0; i < xy.length / 2; i++) { const dx = xy[i * 2] - x, dy = xy[i * 2 + 1] - y, d = dx * dx + dy * dy; if (d <= bd) { bd = d; best = i; } }
    return best < 0 ? null : best;
  };
  const binAt = (x) => {
    if (!binned?.bins.length || x < INSET.l || x > (size?.w || 0) - INSET.r) return null;
    const i = Math.floor((tOf(x) - binned.bins[0].t) / binned.step), b = binned.bins[i];
    return b && binTotal(b) ? i : null;
  };
  const local = (e) => { const r = canvas.current.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  const tipAt = (x, y) => ({ left: x + 12 + 240 > (size?.w || 0) ? Math.max(0, x - 12 - 240) : x + 12, top: Math.max(0, y - 18) });
  const hp = !bars && hover != null ? points[hover] : null;
  const hb = binned && hover != null ? binned.bins[hover] : null;
  const d = summary?.dict;
  return h('div', { className: 'rc-plot', ref: wrap },
    h('canvas', {
      ref: canvas, role: 'img', 'aria-label': label, style: { cursor: hover != null ? 'pointer' : 'crosshair' },
      onPointerDown: (e) => {
        if (e.button !== 0) return;
        drag.current = { x: local(e).x, on: false, touch: e.pointerType !== 'mouse' };
        if (e.pointerType === 'mouse') e.currentTarget.setPointerCapture?.(e.pointerId);
      },
      onPointerMove: (e) => {
        if (e.pointerType !== 'mouse') return;
        const { x, y } = local(e);
        const dr = drag.current;
        if (dr && !dr.touch && (dr.on || Math.abs(x - dr.x) >= 6)) {
          dr.on = true;
          setBrush({ x0: Math.max(INSET.l, Math.min(dr.x, x)), x1: Math.min((size?.w || 0) - INSET.r, Math.max(dr.x, x)) });
          setHover(null);
          return;
        }
        setHover(bars ? binAt(x) : nearest(x, y, 8));
      },
      onPointerUp: (e) => {
        const dr = drag.current;
        drag.current = null;
        const { x, y } = local(e);
        if (dr?.on && brush) {
          setBrush(null);
          const a = tOf(brush.x0), b = tOf(brush.x1);
          if (b - a >= MIN) onBrush(Math.round(a), Math.round(b));
          return;
        }
        if (!dr) return;
        if (binned) {
          const b = binned.bins[binAt(x) ?? -1];
          if (!b) return;
          const a = Math.max(b.t, from), z = Math.min(b.t + binned.step, to);
          if (z - a >= MIN && z - a < span) onBrush(a, z);
          return;
        }
        const i = nearest(x, y, dr.touch ? 16 : 8);
        if (i != null) onOpen(points[i]);
      },
      onPointerLeave: () => { if (!drag.current?.on) setHover(null); },
      onDoubleClick: () => onReset(),
    }),
    brush && h('div', { className: 'rc-brush', 'aria-hidden': 'true', style: { left: brush.x0, width: brush.x1 - brush.x0, top: INSET.t, height: plotH - INSET.t } }),
    hp && d && h('div', { className: 'rc-tip', style: tipAt(screen.current[hover * 2], screen.current[hover * 2 + 1]) },
      h('div', { className: 'r' }, Glyph(hp[2]), h('span', { className: 'truncate' }, d.names[hp[5]] || ''), h('span', { className: 'n' }, dur(hp[1]))),
      hp[7] >= 0 && h('div', { className: 'truncate' }, d.titles[hp[7]]),
      h('div', { className: 'm' }, (hp[6] >= 0 ? `${d.branches[hp[6]]} · ` : '') + stamp(hp[0]))),
    hb && h('div', { className: 'rc-tip', style: tipAt(xOf(hb.t + binned.step / 2), INSET.t) },
      h('div', null, `${summary.sampled ? '~' : ''}${num(binTotal(hb))} ${summary.view === 'jobs' ? 'job' : 'run'}${binTotal(hb) === 1 ? '' : 's'}`),
      [['ok', 'Success'], ['fail', 'Failed'], ['cancelled', 'Cancelled'], ['running', 'Running']].filter(([k]) => hb[k]).map(([k, n]) =>
        h('div', { key: k, className: 'r' }, Glyph(k), n, h('span', { className: 'n' }, num(hb[k])))),
      h('div', { className: 'm' }, `${dayLabel(hb.t)} · ${binned.step >= DAY ? dayLabel(hb.t) : hhmm(hb.t)}–${binned.step >= DAY ? dayLabel(hb.t + binned.step) : hhmm(hb.t + binned.step)}`)),
  );
}

/** The run history's query: the view, the range and every filter but `omit`. */
function histQuery(s, extra = {}, { status = true } = {}) {
  const p = new URLSearchParams();
  p.set('view', s.view || 'auto');
  if (s.from != null && s.to != null) { p.set('from', String(s.from)); p.set('to', String(s.to)); } else p.set('range', s.range);
  for (const d of Object.keys(DIM_LABEL)) if (s[d]) p.set(d, s[d]);
  if (status && s.status.length) p.set('status', s.status.join(','));
  if (s.q) p.set('q', s.q);
  for (const [k, v] of Object.entries(extra)) if (v != null && v !== '') p.set(k, String(v));
  return p.toString();
}

const HIST_EMPTY = { view: null, range: '1d', from: null, to: null, repo: '', workflow: '', branch: '', actor: '', label: '', status: [], q: '' };

function RunHistoryPage({ api, ui }) {
  const [s, setS] = useState(HIST_EMPTY);
  const set = (p) => setS((x) => ({ ...x, ...p }));
  const [qLive, setQLive] = useState('');
  const [yMode, setYMode] = useState('duration');
  const [style, setStyle] = usePlotStyle();
  const [more, setMore] = useState({ rows: [], next: null });
  const [open, setOpen] = useState(null);
  const [tick, setTick] = useState(0);
  const live = s.from == null;
  useEffect(() => { const t = setTimeout(() => set({ q: qLive.trim() }), 250); return () => clearTimeout(t); }, [qLive]);
  // Poll while the range ends now, the tab is visible and no further page is loaded.
  useEffect(() => {
    if (!live || more.rows.length) return;
    const t = setInterval(() => { if (!document.hidden) setTick((x) => x + 1); }, HIST_POLL_MS);
    return () => clearInterval(t);
  }, [live, more.rows.length]);
  const list = useGet(api, `/v1/runners/runs?${histQuery(s, { limit: 50 })}`, [tick]);
  const view = list.data?.view || s.view || 'jobs';
  const jobs = view === 'jobs';
  const queueY = jobs && yMode === 'queue';
  const sum = useGet(api, `/v1/runners/runs/summary?${histQuery(s, { y: queueY ? 'queue' : null })}`, [tick]);
  const facets = useGet(api, `/v1/runners/runs/facets?${histQuery(s, {}, { status: false })}`);
  useEffect(() => setMore({ rows: [], next: null }), [list.data]);

  if (unconfigured(list.err)) return h(NotSetUp, { ui });
  const gated = (list.data?.coverage ?? 0) >= 0.95;
  const rows = [...(list.data?.rows || []), ...more.rows];
  const next = more.rows.length ? more.next : list.data?.next;
  const loadMore = () => api.get(`/v1/runners/runs?${histQuery(s, { limit: 50, cursor: next })}`, { quiet: true })
    .then((r) => setMore((m) => ({ rows: [...m.rows, ...r.rows], next: r.next ?? null }))).catch(() => {});
  const dims = jobs ? ['repo', 'workflow', 'branch', 'actor', 'label'] : ['repo', 'workflow', 'branch', 'actor'];
  const filtered = !!s.q || s.status.length > 0 || dims.some((d) => s[d]);
  const clear = () => { setQLive(''); set({ q: '', status: [], repo: '', workflow: '', branch: '', actor: '', label: '' }); };
  const summary = sum.data;
  const from = summary ? Date.parse(summary.from) : s.from ?? Date.now() - PRESET_MS[s.range];
  const to = summary ? Date.parse(summary.to) : s.to ?? Date.now();
  const counts = summary?.counts || {};
  const noun = jobs ? 'jobs' : 'runs';
  const words = live ? PRESET_WORDS[s.range] : 'this range';
  const queuedN = counts.queued || 0;
  const onlyQueued = s.status.length > 0 && s.status.every((x) => x === 'queued');
  const emptyText = onlyQueued && queuedN ? `Queued ${noun} are not plotted · ${num(queuedN)} below` : filtered ? `No ${noun} match` : `No ${noun} in this range`;
  const median = queueY ? summary?.queue_p50_ms : summary?.p50_ms;
  const aria = summary ? `${num(summary.total)} ${noun} in ${words}${queuedN ? `, plus ${num(queuedN)} queued (not plotted)` : ''}.${median != null ? ` Median ${dur(median)}.` : ''} ${num(counts.fail || 0)} failed.` : 'Loading chart';
  const toggleStatus = (st) => set({ status: s.status.includes(st) ? s.status.filter((x) => x !== st) : [...s.status, st] });
  const opt = (k) => (facets.data?.[k] || []).map((f) => f.value);
  const select = (d) => h(PlatinumSelect, {
    key: d, className: 'input rn-sel' + (s[d] ? ' on' : ''), value: s[d], 'aria-label': DIM_LABEL[d],
    onChange: (e) => set({ [d]: e.target.value }),
  }, h('option', { value: '' }, `Any ${DIM_LABEL[d].toLowerCase()}`), ...[...new Set([...(s[d] ? [s[d]] : []), ...opt(d)])].map((o) => h('option', { key: o, value: o }, o)));

  return h('div', { className: 'rn-page' },
    h(Head, { page: 'runs', actions: h(React.Fragment, null,
        gated && h(ui.Segmented, { ariaLabel: 'View', tall: true, value: view, onChange: (v) => set({ view: v }), options: [{ key: 'workflows', label: 'Workflows' }, { key: 'jobs', label: 'Jobs' }] }),
        gated && h('span', { className: 'rn-ph-sep', 'aria-hidden': 'true' }),
        h(TimeRangePicker, {
          groups: HIST_RANGES, value: live ? s.range : { from: s.from, to: s.to }, custom: true, maxDays: 31,
          onChange: (v) => (typeof v === 'string' ? set({ range: v, from: null, to: null }) : set({ from: v.from, to: Math.min(v.to, Date.now()) })),
        })) }),
    list.data?.empty === 'never' ? h(NoRunsYet, { ui }) : h(React.Fragment, null,
      h('div', { className: 'rn-tb rn-sticky' },
        h(ui.SearchInput, { value: qLive, onChange: setQLive, placeholder: 'Search runs or #PR', className: 'flex-1 min-w-[200px]' }),
        dims.map(select),
        filtered && h(Button, { type: 'button', variant: 'ghost', size: 'sm', onClick: clear }, 'Clear')),
      h('section', { className: 'rn-card rn-chart', 'aria-label': jobs ? 'Job durations' : 'Run durations' },
        h('div', { className: 'rc-h' },
          STATES.filter((st) => st === 'ok' || st === 'fail' || st === 'cancelled' || counts[st] || s.status.includes(st)).map((st) => h('button', {
            key: st, type: 'button', className: 'rn-chip' + (s.status.includes(st) ? ' on' : ''), 'aria-pressed': s.status.includes(st),
            title: st === 'queued' && summary?.waiting?.length ? summary.waiting.map((w) => `${w.reason} (${num(w.n)})`).join(' · ') : G[st]?.[1],
            onClick: () => toggleStatus(st),
          }, Mark(st), h('span', null, G[st][1]), h('span', { className: 'tabular-nums text-zinc-300' }, summary ? num(counts[st] || 0) : '–'))),
          summary && h('dl', { className: 'rc-stats rn-hide-sm' },
            h('div', null, h('dt', null, 'p50'), h('dd', null, dur(summary.p50_ms))),
            h('div', null, h('dt', null, 'p90'), h('dd', null, dur(summary.p90_ms))),
            jobs && h('div', null, h('dt', null, 'Queue p50'), h('dd', null, dur(summary.queue_p50_ms)))),
          jobs && style === 'scatter' && h(ui.Segmented, { ariaLabel: 'Chart value', value: yMode, onChange: setYMode, options: [{ key: 'duration', label: 'Duration' }, { key: 'queue', label: 'Queue' }] })),
        h(RunChart, {
          summary, from, to, preset: live ? s.range : null, queue: queueY, label: aria, emptyText, style,
          onOpen: (p) => setOpen(p[4]),
          onBrush: (a, b) => set({ from: a, to: b }),
          onReset: () => { if (!live) set({ from: null, to: null }); },
        }),
        h('div', { className: 'rc-foot' },
          summary?.sampled && h('span', null, `Showing ${num(summary.points.length)} of ${num(summary.total)}`),
          summary?.waiting?.length > 0 && h('span', null, summary.waiting.map((w) => `${num(w.n)} waiting for ${w.reason.toLowerCase()}`).join(', ')),
          h('span', { className: 'rn-push' }, h(ui.Segmented, { ariaLabel: 'Plot style', value: style, onChange: setStyle, options: PLOT_STYLES.map(([key, label]) => ({ key, label })) })))),
      list.err ? h(Failed, { err: list.err })
        : !list.data ? h(Table, { heads: [['']] }, ui.SkelRows([{ w: 14 }, { w: 260 }, { w: 60 }, { w: 60 }, { w: 50, num: true }], 6))
        : rows.length === 0 ? h(Frame, { className: 'py-10' }, h(ui.EmptyState, {
            title: `No ${noun} ${list.data.empty === 'filters' ? 'match' : 'in this range'}`,
            hint: list.data.empty === 'filters' ? 'Clear a filter or widen the time range.' : 'Nothing ran in this time range: widen it.',
            action: list.data.empty === 'filters' ? h(Button, { type: 'button', variant: 'secondary', onClick: clear }, 'Clear filters')
              : (s.range !== '2d' || !live) ? h(Button, { type: 'button', variant: 'secondary', onClick: () => set({ range: '2d', from: null, to: null }) }, 'Last 2 days') : null,
          }))
        : h(React.Fragment, null,
            jobs ? h(Table, { heads: [['Status'], ['Job'], ['Author', 'rn-hide-sm'], ['Started', 'text-right rn-hide-sm'], ['Queue', 'text-right rn-hide-sm'], ['Duration', 'text-right']] },
                rows.map((r) => h('tr', { key: r.id, className: 'cursor-pointer rh-row', onClick: () => setOpen(r.run_id) },
                  td('rh-state', StateBadge(r.state)),
                  td('rn-grow',
                    h('div', { className: 'rh-title-line' }, r.name, r.waiting && h('span', { className: 'rn-dim' }, ` waiting for ${r.waiting.toLowerCase()}`)),
                    Meta(r.workflow, short(r.repo), h('span', { key: 'l', className: 'font-mono' }, labelShort(r.label)))),
                  td('rn-dim rn-hide-sm', r.actor || '—'), td('rn-n rn-dim rn-hide-sm', ago(r.created_at)),
                  td('rn-n rn-hide-sm', dur(r.queue_ms)), td('rn-n', dur(r.duration_ms)))))
              // The run's title leads (what changed); workflow, repository and branch sit under it. Failure and waiting
              // reasons stay on the title line, where the eye lands.
              : h(Table, { heads: [['Status'], ['Run'], ['Author', 'rn-hide-sm'], ['Started', 'text-right rn-hide-sm'], ['Duration', 'text-right']] },
                rows.map((r) => h('tr', { key: r.id, className: 'cursor-pointer rh-row', onClick: () => setOpen(r.id) },
                  td('rh-state', StateBadge(r.state)),
                  td('rn-grow',
                    h('div', { className: 'rh-title-line' }, r.title || r.workflow,
                      r.failed_job ? h('span', { className: 'rh-why fail' }, `Failed in ${r.failed_job}`)
                        : r.waiting ? h('span', { className: 'rh-why' }, `Waiting for ${r.waiting.toLowerCase()}`) : null),
                    Meta(r.workflow, short(r.repo), r.branch && h('span', { key: 'b', className: 'font-mono' }, r.branch))),
                  td('rn-dim rn-hide-sm', r.actor || '—'), td('rn-n rn-dim rn-hide-sm', ago(r.created_at)),
                  td('rn-n', h('span', { title: r.workflow_p50_ms ? `usually ${dur(r.workflow_p50_ms)}` : undefined }, dur(r.duration_ms)))))),
            next && h('div', { className: 'flex justify-center' }, h(Button, { type: 'button', variant: 'secondary', onClick: loadMore }, 'Show 50 more')))),
    open && h(RunDrawer, { api, ui, runId: open, onClose: () => setOpen(null) }),
  );
}

/** No job ever ran: the one line to change, and the converter. */
function NoRunsYet({ ui }) {
  return h(Frame, { className: 'py-12' }, h(ui.EmptyState, {
    art: rackArt(ui), title: 'No runs yet', hint: 'Change one line in a workflow and push.',
    action: h('div', { className: 'rh-start' },
      h('code', { className: 'rn-tag' }, 'runs-on: platinum-2vcpu-ubuntu-2404'),
      ui.CopyButton && h(ui.CopyButton, { value: 'runs-on: platinum-2vcpu-ubuntu-2404' }),
      h(Button, { type: 'button', variant: 'accent', onClick: () => goRunners('migrate') }, 'Migrate a repository')),
  }));
}

const SEG = { queue: ['Queue', 'bg-zinc-600'], boot: ['Boot', 'bg-zinc-500'], pickup: ['Pickup', 'bg-zinc-400'], run: ['Run', 'bg-zinc-200'], teardown: ['Teardown', 'bg-zinc-700'] };

function RunDrawer({ api, ui, runId, onClose }) {
  const d = useGet(api, `/v1/runners/runs/${runId}`);
  const [shell, setShell] = useState(null);
  if (shell) return h(ShellDrawer, { api, ui, sandboxId: shell, onClose: () => setShell(null) });
  const r = d.data?.run;
  // The run's title leads, as in the table; the workflow sits under it.
  const title = r?.title || r?.workflow || d.data?.workflow || 'Run';
  const longest = Math.max(1, ...(d.data?.jobs || []).map((j) => j.timeline.reduce((a, s) => a + s.ms, 0)));
  // The log shown under the jobs: the one picked, else the first failed job's.
  const [picked, setPicked] = useState(null);
  const logJob = (d.data?.jobs || []).find((j) => j.id === picked) || (picked == null ? (d.data?.jobs || []).find((j) => j.state === 'fail') : null);
  return h(ui.Drawer, { title, subtitle: r?.title ? r.workflow : null, onClose, width: '760px' },
    d.err ? h(Failed, { err: d.err }) : !d.data ? h('div', { className: 'rn-hint' }, 'Loading the run…') : h('div', { className: 'rn-page' },
      // What happened, in one line: state, how long, when and who. Then where it ran, then GitHub.
      r && h('div', { className: 'rd-sum' },
        StateBadge(r.state),
        h('span', { className: 'rd-big tabular-nums' }, dur(r.duration_ms)),
        h('span', { className: 'rn-dim' }, `Started ${ago(r.created_at)}${r.actor ? ` by ${r.actor}` : ''}`),
        h('span', { className: 'rn-push' }, GithubButton(ui, d.data.html_url))),
      h('dl', { className: 'rn-kv' },
        h('dt', null, 'Repository'), h('dd', null, d.data.repo),
        d.data.branch && h(React.Fragment, null, h('dt', null, 'Branch'), h('dd', null, h('code', null, d.data.branch), r?.pr ? h('span', { className: 'rn-dim' }, `  PR #${r.pr}`) : null)),
        d.data.sha && h(React.Fragment, null, h('dt', null, 'Commit'), h('dd', null, h('code', null, d.data.sha.slice(0, 12)))),
      ),
      h('div', { className: 'rn-h2' }, 'Jobs'),
      h(Table, { heads: [['Status'], ['Job'], ['Machine', 'rn-hide-sm'], ['Queue', 'text-right'], ['Duration', 'text-right'], ['', 'text-right']] },
        d.data.jobs.map((j) => h('tr', {
          key: j.id, className: 'cursor-pointer' + (logJob?.id === j.id ? ' bg-zinc-900' : ''), title: 'Show this job\'s log',
          onClick: () => setPicked(logJob?.id === j.id ? -1 : j.id),
        },
          td('rh-state', StateBadge(j.state)),
          td('rn-grow', h('span', { className: 'text-zinc-200', title: j.waiting || undefined }, j.name)),
          td('rn-hide-sm rn-dim', j.machine || j.label),
          td('rn-n rn-dim', dur(j.queue_ms)), td('rn-n', dur(j.duration_ms)),
          td('rn-n', h('span', { className: 'inline-flex gap-1.5' },
            j.sandbox_id && j.state !== 'queued' && h('button', { type: 'button', className: 'rn-chip', title: 'CPU and memory over this job, and the machine it should ask for',
              onClick: (e) => { e.stopPropagation(); onClose(); goRunners('resources', { job: j.id }); } }, ui.Ico?.cpu?.(), 'Resources'),
            canShell(j.vm_state, j.sandbox_id) && ShellBtn(ui, () => setShell(j.sandbox_id))))))),
      d.data.jobs.some((j) => j.waiting) && h('div', { className: 'rn-hint' }, d.data.jobs.find((j) => j.waiting).waiting),
      logJob && h(React.Fragment, null,
        h('div', { className: 'rn-h2' }, `${logJob.name} log`),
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
/* The step name fills the row (a flex row: .rn-grow's table-cell trick would collapse it to nothing). */
.rn-log-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--color-zinc-200); }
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
  if (d.err) return h(Frame, { className: 'text-[13px] px-3 py-2 text-zinc-400' }, d.err.body?.error || d.err.message);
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
  const all = steps.flatMap((s) => s.lines);
  const errors = all.filter((l) => l.kind === 'error').length, warnings = all.filter((l) => l.kind === 'warning').length;
  const gh = d.data.html_url || job.html_url;
  return h('div', { className: 'flex flex-col gap-3' },
    // Actions above the log: find on the left, download and GitHub on the right.
    h('div', { className: 'rn-log-tb' },
      h(ui.SearchInput, { value: q, onChange: setQ, placeholder: 'Find in log', slash: false, className: 'flex-1 min-w-[200px]' }),
      h(Button, { type: 'button', variant: 'secondary', onClick: download }, ui.Ico?.download?.(), 'Download'),
      GithubButton(ui, gh)),
    d.data.truncated && h('div', { className: 'rn-hint' }, `Showing the first ${(d.data.bytes / 1048576).toFixed(0)} MB of the log. Download it from GitHub for the rest.`),
    h('div', { className: 'rn-log' },
      // What the log holds, in one quiet row on its top edge: size first, problems as badges on the right.
      h('div', { className: 'rn-log-h', role: 'status' },
        h('span', { className: 'c' }, hits ? `${num(hits.length)} of ${num(all.length)} lines match` : `${num(all.length)} lines`),
        h('span', { className: 'c' }, `${num(steps.length)} ${steps.length === 1 ? 'step' : 'steps'}`),
        h('span', { className: 'rn-push' },
          errors > 0 && h(ToneBadge, { cls: 'b-err' }, `${num(errors)} ${errors === 1 ? 'error' : 'errors'}`),
          warnings > 0 && h(ToneBadge, { cls: 'b-stop' }, `${num(warnings)} ${warnings === 1 ? 'warning' : 'warnings'}`),
          !errors && !warnings && h('span', { className: 'c' }, 'No errors or warnings'))),
      hits ? h('div', { className: 'rn-log-lines' },
        hits.length ? hits.slice(0, 500).map(line) : h('div', { className: 'rn-log-l' }, h('span'), h('span', { className: 't rn-dim' }, 'No line matches.')),
        hits.length > 500 && h('div', { className: 'rn-log-l' }, h('span'), h('span', { className: 't rn-dim' }, `${num(hits.length - 500)} more matches`)))
      : steps.length === 0 ? h('div', { className: 'rn-log-l' }, h('span'), h('span', { className: 't rn-dim' }, 'The log is empty.'))
      : steps.map((s, i) => {
          const isOpen = opened.has(i);
          const cut = !full[i] && s.lines.length > STEP_LINES;
          return h('details', { key: i, open: isOpen, className: 'rn-log-step' + (s.failed ? ' failed' : ''), onToggle: (e) => e.currentTarget.open !== isOpen && toggle(i, e.currentTarget.open) },
            h('summary', null, h('span', { className: 'rn-log-name' }, s.name), h('span', { className: 'rn-dim tabular-nums' }, num(s.lines.length))),
            isOpen && h('div', { className: 'rn-log-lines' },
              cut && h('button', { type: 'button', className: 'link text-[12px] px-[76px] py-1', onClick: () => setFull((f) => ({ ...f, [i]: true })) },
                `Show the ${num(s.lines.length - STEP_LINES)} earlier lines`),
              (cut ? s.lines.slice(-STEP_LINES) : s.lines).map(line)));
        }),
    ));
}

const LOG_FILTERS = [{ key: 'fail', label: 'Failed jobs' }, { key: '', label: 'All jobs' }];
const LOG_RANGES = [
  [{ key: '1h', label: 'Last hour' }, { key: '4h', label: 'Last 4 hours' }, { key: '12h', label: 'Last 12 hours' }],
  [{ key: '1d', label: 'Last 24 hours' }, { key: '2d', label: 'Last 2 days' }, { key: '7d', label: 'Last 7 days' }],
];

/** Recent finished jobs; one opens with its log. */
function LogsPage({ api, ui }) {
  const [status, setStatus] = useState('fail');
  const [range, setRange] = useState('1d');
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(null);
  // A preset is a range the API names; a custom range goes as its start and end.
  const p = new URLSearchParams({ view: 'jobs', limit: '50', ...(typeof range === 'string' ? { range } : { from: String(range.from), to: String(range.to) }) });
  if (status) p.set('status', status);
  const list = useGet(api, `/v1/runners/runs?${p}`);
  if (unconfigured(list.err)) return h(NotSetUp, { ui });
  const needle = q.trim().toLowerCase();
  const all = (list.data?.rows || []).filter((r) => r.kind === 'job');
  const rows = needle ? all.filter((r) => [r.name, r.workflow, r.repo, r.branch].some((v) => (v || '').toLowerCase().includes(needle))) : all;
  return h('div', { className: 'rn-page' },
    h(Head, { page: 'logs' }),
    h('div', { className: 'rn-tb rn-sticky' },
      h(ui.SearchInput, { value: q, onChange: setQ, placeholder: 'Search jobs, repositories or branches', className: 'flex-1 min-w-[220px]' }),
      h(PlatinumSelect, { className: 'input rn-sel', 'aria-label': 'Jobs', value: status, onChange: (e) => setStatus(e.target.value) },
        LOG_FILTERS.map((f) => h('option', { key: f.key || 'all', value: f.key }, f.label))),
      h(TimeRangePicker, { groups: LOG_RANGES, value: range, onChange: setRange, custom: true, maxDays: 31 })),
    list.err ? h(Failed, { err: list.err })
      : !list.data ? h(Table, { heads: [['']] }, ui.SkelRows([{ w: 60 }, { w: 260 }, { w: 60 }, { w: 50, num: true }], 6))
      : rows.length === 0 ? h(Frame, { className: 'py-10' }, h(ui.EmptyState, {
          art: ui.EaArt?.layers?.(),
          title: needle ? 'No job matches' : status === 'fail' ? 'No failed jobs' : 'No jobs',
          hint: needle ? 'Try another name, repository or branch.' : status === 'fail' ? 'Nothing failed in this time range. Show all jobs, or widen it.' : 'Nothing ran in this time range. Widen it.',
          action: status === 'fail' && !needle ? h(Button, { type: 'button', variant: 'secondary', onClick: () => setStatus('') }, 'Show all jobs') : null,
        }))
      : h(Table, { heads: [['Status'], ['Job'], ['Finished', 'text-right rn-hide-sm'], ['Duration', 'text-right']] },
          rows.map((r) => h('tr', { key: r.id, className: 'cursor-pointer rh-row', onClick: () => setOpen(r) },
            td('rh-state', StateBadge(r.state)),
            td('rn-grow', h('div', { className: 'rh-title-line' }, r.name),
              Meta(r.workflow, short(r.repo), r.branch && h('span', { key: 'b', className: 'font-mono' }, r.branch))),
            td('rn-n rn-dim rn-hide-sm', ago(r.completed_at || r.created_at)), td('rn-n', dur(r.duration_ms))))),
    open && h(ui.Drawer, { title: open.name, subtitle: [open.workflow, short(open.repo), open.branch].filter(Boolean).join(' / '), onClose: () => setOpen(null), width: '880px' },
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

function ChartFrame({ w, max, fmtY, children }) {
  const ih = H - T - B;
  return h('svg', { width: w, height: H, viewBox: `0 0 ${w} ${H}` },
    ...[0, 0.25, 0.5, 0.75, 1].map((f) => {
      const y = T + ih - f * ih;
      return h('g', { key: f }, h('line', { x1: L, x2: w - R, y1: y, y2: y, className: 'grid' }),
        h('text', { x: L - 8, y: y + 3, textAnchor: 'end' }, fmtY(max * f)));
    }),
    children);
}

/**
 * The bucket under the pointer, for a chart of `n` evenly spaced buckets drawn between L and w - R. Pointer events,
 * so a touch shows the same tip; leaving the plot clears it.
 */
function useHoverBucket(n, w) {
  const [i, setI] = useState(null);
  const on = {
    onPointerMove: (e) => {
      const r = e.currentTarget.getBoundingClientRect();
      const k = Math.floor(((e.clientX - r.left - L) / Math.max(1, w - L - R)) * n);
      setI(k >= 0 && k < n ? k : null);
    },
    onPointerLeave: () => setI(null),
  };
  return [i, on];
}

/** The hover tip: the bucket's name, then one row per series with its swatch and value. Kept inside the plot. */
function ChartTip({ w, cx, title, rows }) {
  const left = Math.max(0, Math.min(cx + 12, w - 232));
  return h('div', { className: 'rc-tip', style: { left, top: 4, width: 220 }, role: 'presentation' },
    h('div', { className: 'm' }, title),
    rows.map(([label, color, value, dash]) => h('div', { key: label, className: 'r' },
      h('i', { className: 'rn-sw' + (dash ? ' dash' : ''), style: { '--sw': color } }), label, h('span', { className: 'n' }, value))));
}

/** The series' names beside the chart, each with the swatch its marks use. */
export function Legend({ series }) {
  return h('div', { className: 'rn-legend' }, series.map((x) => h('span', { key: x.label },
    h('i', { className: 'rn-sw' + (x.dash ? ' dash' : ''), style: { '--sw': x.color } }), x.label)));
}

/** Stacked bars, one per bucket: `series` is [{ label, color, values }], bottom first. */
function Bars({ series, xl, title, fmtY, fmtV = fmtY }) {
  const [ref, w] = useWidth();
  const n = series[0]?.values.length || 0;
  const [hi, on] = useHoverBucket(n, w);
  const total = (i) => series.reduce((a, x) => a + (x.values[i] || 0), 0);
  const max = nice(Math.max(1, ...Array.from({ length: n }, (_, i) => total(i))));
  const iw = w - L - R, ih = H - T - B, bw = iw / Math.max(1, n);
  const every = Math.ceil(n / Math.max(2, Math.floor(iw / 70)));
  return h('div', { ref, className: 'rn-plot', ...on },
    h(ChartFrame, { w, max, fmtY },
      hi != null && h('rect', { x: L + hi * bw, y: T, width: bw, height: ih, className: 'rn-hi' }),
      ...Array.from({ length: n }, (_, i) => { let y = T + ih; return series.map((x, k) => { const hh = ((x.values[i] || 0) / max) * ih; y -= hh;
        return h('rect', { key: `${i}.${k}`, x: L + i * bw + bw * 0.15, y, width: bw * 0.7, height: Math.max(0, hh), style: { fill: x.color } }); }); }),
      ...Array.from({ length: n }, (_, i) => i % every === 0 ? h('text', { key: 'x' + i, x: L + i * bw + bw / 2, y: H - 6, textAnchor: 'middle' }, xl(i)) : null)),
    hi != null && h(ChartTip, { w, cx: L + (hi + 0.5) * bw, title: title(hi),
      rows: [...[...series].reverse().map((x) => [x.label, x.color, fmtV(x.values[hi] || 0)]), ['Total', 'transparent', fmtV(total(hi))]] }));
}

/** Lines over the same buckets: `series` is [{ label, color, values, dash }]; a bucket with no data breaks the line. */
function Lines({ series, xl, title, fmtY }) {
  const [ref, w] = useWidth();
  const n = series[0]?.values.length || 0;
  const [hi, on] = useHoverBucket(n, w);
  const max = nice(Math.max(1, ...series.flatMap((x) => x.values.filter((v) => v != null))));
  const iw = w - L - R, ih = H - T - B, x = (i) => L + ((i + 0.5) * iw) / Math.max(1, n), y = (v) => T + ih - (v / max) * ih;
  const every = Math.ceil(n / Math.max(2, Math.floor(iw / 70)));
  const paths = (v) => { const out = []; let cur = []; v.forEach((val, i) => { if (val == null) { if (cur.length) out.push(cur); cur = []; } else cur.push(`${x(i)},${y(val)}`); }); if (cur.length) out.push(cur); return out; };
  return h('div', { ref, className: 'rn-plot', ...on },
    h(ChartFrame, { w, max, fmtY },
      hi != null && h('line', { x1: x(hi), x2: x(hi), y1: T, y2: T + ih, className: 'rn-cross' }),
      ...series.flatMap((s, si) => paths(s.values).map((pts, k) => pts.length === 1
        ? h('circle', { key: `${si}.${k}`, cx: pts[0].split(',')[0], cy: pts[0].split(',')[1], r: 2, style: { fill: s.color } })
        : h('polyline', { key: `${si}.${k}`, fill: 'none', style: { stroke: s.color }, strokeWidth: 1.5, strokeDasharray: s.dash ? '4 3' : undefined, points: pts.join(' ') }))),
      hi != null && series.map((s, si) => s.values[hi] != null && h('circle', { key: 'h' + si, cx: x(hi), cy: y(s.values[hi]), r: 3.5, style: { fill: s.color }, className: 'rn-dot' })),
      ...Array.from({ length: n }, (_, i) => i % every === 0 ? h('text', { key: 'x' + i, x: x(i), y: H - 6, textAnchor: 'middle' }, xl(i)) : null)),
    hi != null && h(ChartTip, { w, cx: x(hi), title: title(hi),
      rows: series.map((s) => [s.label, s.color, s.values[hi] == null ? 'No runs' : fmtY(s.values[hi]), s.dash]) }));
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
    actions: holding ? h(Button, { type: 'button', variant: 'secondary', onClick: release }, 'Release VM') : null,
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
  const [details, setDetails] = useState(false);
  useEffect(() => { const t = setInterval(() => setTick((x) => x + 1), 10_000); return () => clearInterval(t); }, []);
  const vms = useGet(api, '/v1/runners/vms', [tick]);
  const fails = useGet(api, '/v1/runners/spawn-failures', [tick]);
  const head = h(Head, { page: 'live' });
  if (unconfigured(vms.err)) return h(NotSetUp, { ui });
  if (vms.err) return h('div', { className: 'rn-page' }, head, h(Failed, { err: vms.err }));
  const all = vms.data?.vms || [];
  const live = all.filter((v) => LIVE.has(v.state)), past = all.filter((v) => !LIVE.has(v.state));
  const now = Date.now();
  const busy = live.filter((v) => v.state === 'busy').length;
  const recent = (fails.data?.failures || []).filter((f) => now - Date.parse(f.failed_at) < 86_400_000);
  // A machine is named by the job it ran; its runner name is only an id.
  const vmTitle = (v) => {
    const j = v.job;
    if (!j) return h('span', { className: 'p' }, v.state === 'busy' ? 'Running a job' : 'Waiting for a job');
    const text = [j.workflow, j.name].filter(Boolean).join(' / ');
    return j.url ? h('a', { className: 'p', href: j.url, target: '_blank', rel: 'noreferrer', title: v.runner_name }, text)
      : h('span', { className: 'p', title: v.runner_name }, text);
  };
  const vmCell = (v, extra) => h('div', { className: 'rn-cell' },
    vmTitle(v),
    h('span', { className: 's' }, [short(v.repo), v.job?.branch, sizeOf(v.label) ? `${sizeOf(v.label)} vCPU` : v.label, extra].filter(Boolean).join(' / ')));
  return h('div', { className: 'rn-page' }, head,
    recent.length > 0 && h('div', { className: 'flex flex-col gap-2' },
      h(UiAlert, { variant: 'destructive',
        actions: h(Button, { variant: 'ghost', size: 'sm', 'aria-expanded': details, onClick: () => setDetails((d) => !d) }, details ? 'Hide' : 'Details') },
        `${recent.length} job${recent.length === 1 ? '' : 's'} couldn't start a machine in the last 24 hours.`),
      details && h(Table, { heads: [['When'], ['Machine'], ['Why']] },
        recent.slice(0, 20).map((f) => h('tr', { key: f.id },
          td('rn-dim', ago(f.failed_at)),
          td('', h('div', { className: 'rn-cell' }, h('span', { className: 'p' }, labelShort(f.label)), h('span', { className: 's' }, short(f.repo)))),
          td('rn-grow rn-dim', h('span', { title: f.reason }, f.reason)))))),
    Kpis(
      h(Kpi, { ui, k: 'Running a job', v: vms.data ? num(busy) : null }),
      h(Kpi, { ui, k: 'Starting or idle', v: vms.data ? num(live.length - busy) : null }),
      h(Kpi, { ui, k: 'Failed to start, 24h', v: fails.data ? num(recent.length) : null })),
    h(Card, { title: 'Running now', meta: vms.data ? num(live.length) : null, flush: true },
      !vms.data ? h(Table, { flush: true, heads: [['']] }, ui.SkelRows([{ w: 60 }, { w: 200 }, { w: 50, num: true }], 3))
        : live.length === 0 ? h('div', { className: 'py-8' }, h(ui.EmptyState, { title: 'No runner VMs right now', hint: 'A VM shows here while it starts, runs a job or waits for one.' }))
        : h(Table, { flush: true, heads: [['State'], ['Runner'], ['Job', 'text-right rn-hide-sm'], ['Up', 'text-right'], ['', 'text-right']] },
            live.map((v) => h('tr', { key: v.runner_name, className: 'rh-row' },
              td('rh-state', StateBadge(v.state)),
              td('rn-grow', vmCell(v, v.hold_until && Date.parse(v.hold_until) > now ? `held until ${new Date(v.hold_until).toLocaleTimeString()}` : null)),
              td('rn-n rn-dim rn-hide-sm', v.job_id ?? '—'), td('rn-n', dur(now - Date.parse(v.created_at))),
              td('rn-n', canShell(v.state, v.sandbox_id) && ShellBtn(ui, () => setShell(v.sandbox_id))))))),
    shell && h(ShellDrawer, { api, ui, sandboxId: shell, onClose: () => setShell(null) }),
    past.length > 0 && h(Card, { title: 'Recently finished', meta: num(Math.min(20, past.length)), flush: true },
      h(Table, { flush: true, heads: [['State'], ['Runner'], ['Why it ended', 'rn-hide-sm'], ['Lasted', 'text-right'], ['Ended', 'text-right rn-hide-sm']] },
        past.slice(0, 20).map((v) => h('tr', { key: v.runner_name, className: 'rh-row' },
          td('rh-state', StateBadge(v.state)), td('rn-grow', vmCell(v)),
          td('rn-dim rn-hide-sm', v.reason || '—'),
          td('rn-n', v.finished_at ? dur(Date.parse(v.finished_at) - Date.parse(v.created_at)) : '—'),
          td('rn-n rn-dim rn-hide-sm', ago(v.finished_at)))))),
  );
}

// ── labels ─────────────────────────────────────────────────────────────────

const OS = [['2404', 'Ubuntu 24.04'], ['2204', 'Ubuntu 22.04'], ['2404-arm', '24.04 arm64'], ['2204-arm', '22.04 arm64']];

function LabelsPage({ api, ui }) {
  const [os, setOs] = useState('2404');
  const cat = useGet(api, '/v1/runners/labels');
  const head = h(Head, { page: 'labels' });
  if (cat.err) return h('div', { className: 'rn-page' }, head, h(Failed, { err: cat.err }));
  const rows = (cat.data?.labels || []).filter((l) => l.label.endsWith(`-ubuntu-${os}`));
  const reasons = [...new Set(rows.map((l) => l.unavailable_reason).filter(Boolean))];
  return h('div', { className: 'rn-page' }, head,
    h('div', { className: 'rn-tb' },
      h(ui.Segmented, { ariaLabel: 'Image', value: os, onChange: setOs, options: OS.map(([key, label]) => ({ key, label })) })),
    h(Card, { title: OS.find(([k]) => k === os)[1], meta: cat.data ? `${num(rows.length)} machines` : null, flush: true,
      foot: reasons.length > 0 ? `Dimmed machines wait in the queue: ${reasons.join('; ')}.` : null },
      !cat.data ? h(Table, { flush: true, heads: [['']] }, ui.SkelRows([{ w: 60 }, { w: 40 }, { w: 220 }, { w: 50, num: true }], 5))
        : h(Table, { flush: true, heads: [['Machine'], ['runs-on'], ['Per minute', 'text-right'], ['vs GitHub-hosted', 'text-right rn-hide-md'], ['Jobs, 7d', 'text-right rn-hide-sm'], ['Queue p50', 'text-right rn-hide-sm']] },
            rows.map((l) => h('tr', { key: l.label, className: 'rh-row' + (l.available ? '' : ' rn-dim'), title: l.unavailable_reason || undefined },
              td('', h('div', { className: 'rn-cell' }, h('span', { className: 'p' }, `${l.vcpu} vCPU`), h('span', { className: 's' }, `${l.memory_gb} GB memory, ${l.disk_gb} GB disk`))),
              td('rn-grow', h('span', { className: 'inline-flex items-center gap-2' }, h('code', { className: 'rn-mono text-zinc-200' }, l.label), ui.CopyButton && h(ui.CopyButton, { value: l.label }))),
              td('rn-n', h('span', { title: cat.data.billing_note || undefined }, '$' + l.price_per_minute_usd.toFixed(4))),
              td('rn-n rn-dim rn-hide-md', h('span', { title: 'GitHub-hosted: $' + l.hosted_price_per_minute_usd.toFixed(3) + ' a minute' }, `${Math.round((1 - l.price_per_minute_usd / l.hosted_price_per_minute_usd) * 100)}% less`)),
              td('rn-n rn-hide-sm', l.jobs_7d ? num(l.jobs_7d) : '—'), td('rn-n rn-dim rn-hide-sm', dur(l.queue_p50_ms)))))),
  );
}

// ── repositories ───────────────────────────────────────────────────────────

/** What a sync says of the installations it left as they were: how many, and each reason once. */
export const notSynced = (errors) =>
  `${errors.length} ${errors.length === 1 ? 'installation' : 'installations'} not synced: ${[...new Set(errors.map((e) => e.error))].join('; ')}`;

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
    if (r.errors?.length) ui.toast.error(notSynced(r.errors));
    setTick((x) => x + 1);
  }).catch(() => {}).finally(() => setBusy('')); };
  const patch = (r, body) => { setBusy(r.full_name); api.patch(`/v1/runners/repos/${r.full_name}`, body).then(() => setTick((x) => x + 1)).catch(() => {}).finally(() => setBusy('')); };
  const toggle = (r) => patch(r, { enabled: !r.enabled });
  const all = repos.data?.repos || [];
  const shown = all.filter((r) => r.full_name.toLowerCase().includes(q.trim().toLowerCase()));
  const accounts = (insts.data?.installations || []);
  const ConnectBtn = (label, icon) => h(Button, { type: 'button', variant: 'accent', disabled: !canManage || busy === 'connect', onClick: connect,
    title: canManage ? undefined : 'Only an org owner or admin can connect GitHub' }, busy !== 'connect' && icon, busy === 'connect' ? 'Opening GitHub…' : label);
  if (repos.data && !all.length && !accounts.length) {
    return h(Frame, { className: 'py-12' }, h(ui.EmptyState, {
      art: ui.EaArt?.layers?.(),
      title: 'Connect GitHub to run jobs on Platinum',
      hint: 'Install the runner GitHub App on an account you administer, then choose its repositories.',
      action: ConnectBtn('Connect GitHub', Ico.github?.()),
    }));
  }
  const enabled = all.filter((r) => r.enabled).length;
  const sw = (on, label, title, disabled, onClick) => h(Switch, { checked: !!on, 'aria-label': label, title, disabled, onCheckedChange: onClick, className: 'align-middle' });
  return h('div', { className: 'rn-page' },
    h(Head, { page: 'repositories', actions: h(React.Fragment, null,
      h(Button, { type: 'button', variant: 'secondary', disabled: !canManage || busy === 'sync', onClick: sync }, busy === 'sync' ? 'Syncing…' : 'Sync with GitHub'),
      ConnectBtn('Add repositories', h(AddIcon))) }),
    h('div', { className: 'rn-tb' },
      h(ui.SearchInput, { value: q, onChange: setQ, placeholder: 'Filter repositories', className: 'flex-1 min-w-[180px] max-w-[360px]' }),
      repos.data && h('span', { className: 'rn-count rn-push' }, `${enabled} of ${all.length} enabled`)),
    h(Card, { title: 'Repositories', meta: accounts.length ? accounts.map((a) => a.account_login + (a.suspended_at ? ' (suspended)' : '')).join(', ') : null, flush: true,
      foot: shown.some((r) => r.enabled && !r.jobs_7d) ? 'An enabled repository with no jobs this week still runs elsewhere. Point its jobs at a machine from Machines.' : null },
      !repos.data ? h(Table, { flush: true, heads: [['']] }, ui.SkelRows([{ w: 200 }, { w: 50 }, { w: 40, num: true }, { w: 30, num: true }], 4))
        : shown.length === 0 ? h('div', { className: 'py-8' }, h(ui.EmptyState, { title: `No repository matches “${q}”` }))
        : h(Table, { flush: true, heads: [['Repository'], ['Jobs, 7d', 'text-right'], ['Last job', 'text-right rn-hide-sm'], ['Sticky disk', 'text-right rn-hide-sm'], ['Keep failed VM', 'rn-hide-md'], ['Enabled', 'text-right']] },
            shown.map((r) => h('tr', { key: r.full_name, className: 'rh-row' + (r.installation_id === null ? ' rn-dim' : '') },
              td('rn-grow', h('div', { className: 'rn-cell' }, h('span', { className: 'p' }, r.full_name),
                h('span', { className: 's' }, r.installation_id === null ? 'No longer granted' : r.private ? 'Private' : 'Public'))),
              td('rn-n' + (r.jobs_7d ? '' : ' rn-dim'), num(r.jobs_7d || 0)),
              td('rn-n rn-dim rn-hide-sm', ago(r.last_job_at)),
              td('rn-n rn-hide-sm', sw(r.sticky_disk, `Sticky disk for ${r.full_name}`, `Jobs find /mnt/sticky as the last successful default-branch job left it`,
                !canManage || busy === r.full_name, () => patch(r, { sticky_disk: !r.sticky_disk }))),
              td('rn-hide-md', h(PlatinumSelect, {
                className: 'input', style: { width: 112, height: 30 }, 'aria-label': `Keep a failed job's VM of ${r.full_name} for a debug shell`,
                value: String(r.debug_hold_minutes || 0), disabled: !canManage || busy === r.full_name,
                onChange: (e) => patch(r, { debug_hold_minutes: Number(e.target.value) }),
              }, HOLDS.map(([m, t]) => h('option', { key: m, value: String(m) }, t)))),
              td('rn-n', sw(r.enabled, `Run ${r.full_name} on Platinum`, undefined,
                !canManage || busy === r.full_name || (r.installation_id === null && !r.enabled), () => toggle(r))))))),
  );
}

// ── sticky disks ───────────────────────────────────────────────────────────

const HOLDS = [[0, 'Off'], [15, '15 min'], [30, '30 min'], [60, '1 hour']];
const COPY_STATE = { forking: 'Forking', leased: 'In a job', current: 'Current version', discarding: 'Deleting', discarded: 'Discarded' };

function StickyPage({ api, ui, canManage }) {
  const [tick, setTick] = useState(0);
  const s = useGet(api, '/v1/runners/sticky', [tick]);
  const head = h(Head, { page: 'sticky', actions: h(Button, { type: 'button', variant: 'secondary', onClick: () => goRunners('repositories') }, 'Choose repositories') });
  if (unconfigured(s.err)) return h(NotSetUp, { ui });
  if (s.err) return h('div', { className: 'rn-page' }, head, h(Failed, { err: s.err }));
  const del = async (d) => {
    const go = () => api.del(`/v1/runners/sticky/disks/${d.id}`).then(() => setTick((x) => x + 1));
    if (ui.confirm) await ui.confirm({ title: `Delete the sticky disk of ${d.repo}?`, body: 'Its next job starts with an empty disk.', confirmLabel: 'Delete', danger: true, action: go });
    else await go().catch(() => {});
  };
  const disks = s.data?.disks || [], copies = s.data?.copies || [];
  const mount = s.data?.mount_path || '/mnt/sticky';
  return h('div', { className: 'rn-page' }, head,
    h(Card, { title: 'Disks', meta: s.data ? num(disks.length) : null, flush: true,
      foot: h('span', null, 'Each job mounts its own copy at ', h('code', { className: 'rn-mono' }, mount),
        '. A successful job\'s copy becomes the next version. Failed jobs and pull requests from public repositories never write it.') },
      !s.data ? h(Table, { flush: true, heads: [['']] }, ui.SkelRows([{ w: 200 }, { w: 60 }, { w: 60, num: true }], 3))
        : disks.length === 0 ? h('div', { className: 'py-8' }, h(ui.EmptyState, { title: 'No sticky disks yet', hint: 'A repository with a sticky disk gets one at its first job.' }))
        : h(Table, { flush: true, heads: [['Repository'], ['Versions', 'text-right'], ['Last version', 'text-right rn-hide-sm'], ['Last used', 'text-right'], ['', 'text-right']] },
            disks.map((d) => h('tr', { key: d.id, className: 'rh-row' },
              td('rn-grow', h('div', { className: 'rn-cell' }, h('span', { className: 'p' }, d.repo), d.key !== 'default' && h('span', { className: 's' }, d.key))),
              td('rn-n', num(d.generation)), td('rn-n rn-dim rn-hide-sm', d.committed_at ? ago(d.committed_at) : 'None yet'), td('rn-n rn-dim', ago(d.last_used_at)),
              td('rn-n', canManage && (ui.IconBtn ? h(ui.IconBtn, { icon: 'trash', label: `Delete the sticky disk of ${d.repo}`, danger: true, onClick: () => del(d) })
                : h(Button, { type: 'button', variant: 'ghost', size: 'sm', onClick: () => del(d) }, 'Delete'))))))),
    copies.length > 0 && h(Card, { title: 'Recent job copies', meta: num(Math.min(20, copies.length)), flush: true },
      h(Table, { flush: true, heads: [['Runner'], ['State'], ['Why', 'rn-hide-md'], ['When', 'text-right']] },
        copies.slice(0, 20).map((c) => h('tr', { key: c.id, className: 'rh-row' },
          td('', h('div', { className: 'rn-cell' }, h('span', { className: 'p mono' }, c.runner_name), h('span', { className: 's' }, short(c.repo)))),
          td('', COPY_STATE[c.state] || c.state), td('rn-grow rn-dim rn-hide-md', c.reason || '—'), td('rn-n rn-dim', ago(c.created_at)))))),
  );
}

// ── performance ────────────────────────────────────────────────────────────

const PERF_RANGES = [[{ key: '1d', label: 'Last 24 hours' }, { key: '7d', label: 'Last 7 days' }, { key: '30d', label: 'Last 30 days' }]];
const RANGE_WORDS = { '1d': 'the day before', '7d': 'the 7 days before', '30d': 'the 30 days before' };
const CHARTS = [{ key: 'runs', label: 'Runs' }, { key: 'queue', label: 'Queue time' }, { key: 'duration', label: 'Duration' }];

function PerformancePage({ api, ui }) {
  const [range, setRange] = useState('7d');
  const [mode, setMode] = useState('runs');
  const p = useGet(api, `/v1/runners/performance?range=${range}`);
  const head = h(Head, { page: 'performance', actions: h(TimeRangePicker, { groups: PERF_RANGES, value: range, onChange: setRange }) });
  if (unconfigured(p.err)) return h(NotSetUp, { ui });
  if (p.err) return h('div', { className: 'rn-page' }, head, h(Failed, { err: p.err }));
  const d = p.data;
  const xl = (i) => {
    if (!d) return '';
    const t = new Date(Date.parse(d.start) + i * d.bucket_ms);
    return range === '1d' ? t.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : t.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  };
  const rate = (t) => (t.ok + t.failed ? t.ok / (t.ok + t.failed) : null);
  const vs = RANGE_WORDS[range];
  // One delta per figure, beside it; the comparison it makes is in its title.
  const delta = (txt) => (txt ? `${txt} vs ${vs}` : `No change vs ${vs}`);
  const c = d?.current, pv = d?.previous;
  const bucket = range === '1d' ? 'per hour' : 'per day';
  // One list of series feeds the marks, the legend and the hover tip, so their colours always agree.
  const B = d?.buckets || [];
  const perfSeries = mode === 'runs'
    ? [{ label: 'Success', color: 'var(--rc-ok)', values: B.map((b) => b.ok) },
       { label: 'Cancelled', color: 'color-mix(in srgb, var(--rc-ok) 35%, transparent)', values: B.map((b) => b.cancelled) },
       { label: 'Failed', color: 'var(--rc-fail)', values: B.map((b) => b.failed) }]
    : [{ label: 'p50', color: 'var(--color-zinc-200)', values: B.map((b) => (mode === 'queue' ? b.queue_p50_ms : b.duration_p50_ms)) },
       { label: 'p90', color: 'var(--color-zinc-500)', dash: true, values: B.map((b) => (mode === 'queue' ? b.queue_p90_ms : b.duration_p90_ms)) }];
  const tipTitle = (i) => {
    const t = new Date(Date.parse(d.start) + i * d.bucket_ms);
    return range === '1d'
      ? `${t.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}, ${t.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`
      : t.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  };
  return h('div', { className: 'rn-page' }, head,
    !d ? h(Frame, { className: 'rn-hint px-4 py-6' }, 'Loading…') : h(React.Fragment, null,
      Kpis(
        h(Kpi, { ui, k: 'Runs', v: num(c.runs), s: delta(change(c.runs, pv.runs)) }),
        h(Kpi, { ui, k: 'Success rate', v: rate(c) == null ? '—' : pct(rate(c)),
          s: delta(rate(c) != null && rate(pv) != null ? `${(rate(c) - rate(pv)) * 100 >= 0 ? '+' : '−'}${Math.abs((rate(c) - rate(pv)) * 100).toFixed(1)} pts` : null) }),
        h(Kpi, { ui, k: 'Queue p50', v: dur(c.queue_p50_ms), s: delta(change(c.queue_p50_ms, pv.queue_p50_ms)) }),
        h(Kpi, { ui, k: 'Duration p50', v: dur(c.duration_p50_ms), s: delta(change(c.duration_p50_ms, pv.duration_p50_ms)) })),
      h(Card, {
        label: CHARTS.find((x) => x.key === mode).label,
        lead: h(ui.Segmented, { ariaLabel: 'Chart', value: mode, onChange: setMode, options: CHARTS }),
        actions: h(React.Fragment, null,
          h(Legend, { series: perfSeries }),
          h('span', { className: 'rn-count' }, bucket)),
      },
        !d.buckets.some((b) => b.ok || b.cancelled || b.failed)
          ? h(ui.EmptyState, { title: 'No runs in this range', hint: 'The chart fills in once jobs run on Platinum.' })
          : mode === 'runs'
            ? h(Bars, { series: perfSeries, xl, title: tipTitle, fmtY: num })
            : h(Lines, { series: perfSeries, xl, title: tipTitle, fmtY: dur })),
      h(Card, { title: 'Slowest workflows', meta: d.workflows.length ? num(d.workflows.length) : null, flush: true },
        d.workflows.length === 0 ? h('div', { className: 'py-8' }, h(ui.EmptyState, { title: 'No finished runs in this range' }))
          : h(Table, { flush: true, heads: [['Workflow'], ['Runs', 'text-right'], ['p50', 'text-right'], ['p95', 'text-right rn-hide-sm'], ['Change', 'text-right'], ['Failed', 'text-right rn-hide-sm']] },
              d.workflows.map((w) => h('tr', { key: w.repo + '\n' + w.workflow },
                td('rn-grow', h('div', { className: 'rn-cell' }, h('span', { className: 'p' }, w.workflow), h('span', { className: 's' }, w.repo))),
                td('rn-n', num(w.runs)), td('rn-n', dur(w.p50_ms)), td('rn-n rn-dim rn-hide-sm', dur(w.p95_ms)),
                td('rn-n ' + (w.change != null && w.change >= 0.2 ? 'b-stop' : 'rn-dim'), w.change == null ? '—' : change(w.p50_ms, w.previous_p50_ms)),
                td('rn-n rn-hide-sm', w.runs ? Math.round((w.failed / w.runs) * 100) + '%' : '—'))))),
    ),
  );
}

// ── shared: job pages, prices, state colours ───────────────────────────────

const MORE_CSS = `
.rn-kpis-4 { grid-template-columns: repeat(4, minmax(0, 1fr)); }
@media (max-width: 1100px) { .rn-kpis-4 { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@media (max-width: 767px) { .rn-kpis-4 { grid-template-columns: 1fr; } }
.rn-grid2 { display: grid; grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr); gap: 16px; }
@media (max-width: 1100px) { .rn-grid2 { grid-template-columns: minmax(0, 1fr); } }
.rn-card { border: 1px solid var(--color-zinc-800); min-width: 0; }
.rn-card-h { display: flex; align-items: center; gap: 10px; padding: 10px 14px; border-bottom: 1px solid var(--color-zinc-900); }
.rn-card-h .t { font: 500 13px var(--font-sans); color: var(--color-zinc-200); }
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
`;

// One page structure for every Runners page: the head (title, a line, the page's controls, the group's tabs), a
// toolbar, then cards. A card has a head row (title, a count, its own controls) and holds a chart or a table edge
// to edge; numbers sit in one stat strip per page.
const PAGE_CSS = `
.rn-ph { margin-bottom: 4px; }
.rn-ph-sep { width: 1px; height: 20px; background: var(--color-zinc-800); margin: 0 4px; }
.rn-ph-row { display: flex; align-items: flex-start; gap: 12px 16px; flex-wrap: wrap; }
.rn-ph-t { flex: 1 1 260px; min-width: 0; }
.rn-ph-t h1 { font: 500 18px/32px var(--font-mono); color: var(--color-zinc-100); margin: 0; }
.rn-ph-t p { margin: 0; font-size: 13px; line-height: 20px; color: var(--color-zinc-500); max-width: 620px; }
.rn-ph-a { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-height: 32px; }
.rn-ph .rn-tabs { margin: 14px 0 0; }
.rn-tb { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }
.rn-tb .rn-push { margin-left: auto; }
/* Filters stay under the top bar while the list scrolls; the page colour runs to the content edges so rows never show
   beside it. */
.rn-sticky { position: sticky; top: var(--dx-top, 56px); z-index: 5; background: var(--dx-page, var(--ui-page)); margin: -10px -24px; padding: 10px 24px; }
@media (max-width: 767px) { .rn-sticky { margin-inline: -16px; padding-inline: 16px; } }
.rn-tb .rn-count { font-size: 12.5px; color: var(--color-zinc-500); font-variant-numeric: tabular-nums; }
.rn-sel { width: 148px; min-width: 0; }
.rn-sel.on { border-color: var(--color-zinc-400); color: var(--color-zinc-100); }
.rn-card { background: var(--ui-surface, transparent); }
.rn-card-h { min-height: 44px; padding: 6px 14px; flex-wrap: wrap; }
.rn-card-h .t { font: 500 13px/20px var(--font-sans); color: var(--color-zinc-200); margin: 0; }
.rn-card-h .m { margin-left: 0; font-size: 12px; color: var(--color-zinc-500); font-variant-numeric: tabular-nums; }
.rn-card-h .a { margin-left: auto; display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.rn-card-f { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 8px 14px; border-top: 1px solid var(--color-zinc-900); font-size: 12px; color: var(--color-zinc-500); }
.rn-card-f .rn-push { margin-left: auto; }
.rn-card .data-table thead th { font-weight: 400; }
.rn-card-h .rn-legend { margin: 0; font: 12px var(--font-sans); gap: 12px; }
.rn-sw { display: inline-block; width: 10px; height: 10px; flex: none; background: var(--sw); }
.rn-sw.dash { height: 0; border-top: 2px dashed var(--sw); background: none; }
.rn-legend .rn-sw { margin-right: 6px; }
.rc-tip .r .rn-sw { margin-right: 2px; }
.rn-plot { position: relative; touch-action: pan-y; }
.rn-plot .rn-hi { fill: var(--color-zinc-500); opacity: .12; }
.rn-plot .rn-cross { stroke: var(--color-zinc-500); stroke-dasharray: 2 3; }
.rn-plot .rn-dot { stroke: var(--dx-page, var(--ui-page)); stroke-width: 2; }
.rn-card > .rn-plot, .rn-card .rn-card-b > .rn-plot { margin-top: 2px; }
.rn-cell { display: flex; flex-direction: column; min-width: 0; }
.rn-cell .p { color: var(--color-zinc-100); font-size: 13.5px; line-height: 20px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rn-cell .p.mono { font: 12.5px/20px var(--font-mono); }
.rn-cell .s { color: var(--color-zinc-500); font-size: 12px; line-height: 18px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rn-mono { font-family: var(--font-mono); font-size: 12.5px; }
.rn-sug { display: inline-flex; align-items: center; gap: 6px; font: 12.5px var(--font-mono); color: var(--color-zinc-300); white-space: nowrap; }
.rn-sug .to { color: var(--color-zinc-100); }
.rn-sug .ar { color: var(--color-zinc-600); }
.rn-set { display: flex; flex-direction: column; }
.rn-set-row { display: flex; align-items: center; gap: 16px; padding: 14px; border-top: 1px solid var(--color-zinc-900); }
.rn-set-row:first-child { border-top: 0; }
.rn-set-row .l { flex: 1; min-width: 0; }
.rn-set-row .l b { display: block; font-weight: 500; font-size: 13px; color: var(--color-zinc-200); }
.rn-set-row .l span { display: block; font-size: 12.5px; color: var(--color-zinc-500); margin-top: 2px; }
.rn-split { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); border: 1px solid var(--color-zinc-800); }
.rn-split > section + section { border-left: 1px solid var(--color-zinc-800); }
.rn-split .rn-card-h { border-bottom: 1px solid var(--color-zinc-900); }
.rn-split > section { display: flex; flex-direction: column; min-width: 0; }
.rn-split .rn-code { flex: 1; resize: none; }
@media (max-width: 1100px) { .rn-split { grid-template-columns: minmax(0, 1fr); } .rn-split > section + section { border-left: 0; border-top: 1px solid var(--color-zinc-800); } }
.rn-log-h { display: flex; align-items: center; gap: 12px; padding: 6px 6px 6px 12px; border-bottom: 1px solid var(--color-zinc-800); font: 12px var(--font-sans); color: var(--color-zinc-500); flex-wrap: wrap; }
.rn-log-h .c { display: inline-flex; align-items: center; gap: 5px; font-variant-numeric: tabular-nums; }
.rn-log-h .c.err { color: var(--rn-fail); } .rn-log-h .c.warn { color: var(--rn-queue); }
.rn-log-h .rn-push { margin-left: auto; display: flex; align-items: center; gap: 6px; }
.rn-log-h { padding: 8px 12px; background: color-mix(in srgb, var(--color-zinc-900) 40%, transparent); }
.rn-log-tb { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.rn-back { display: inline-flex; align-items: center; gap: 6px; font-size: 12.5px; color: var(--color-zinc-500); margin-bottom: 8px; }
.rn-back:hover { color: var(--color-zinc-200); }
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

/** A figure tile, the Billing page's (shell.css .dx-kpi): label, the figure, one line of context. */
function Kpi({ k, v, s }) {
  return h('div', { className: 'dx-kpi min-w-0' },
    h('div', { className: 'dx-kpi-label truncate' }, k),
    v == null
      ? h('span', { className: 'skeleton', style: { display: 'block', width: 84, height: 28, marginTop: 10 } })
      : h('div', { className: 'dx-kpi-value tabular-nums truncate' }, v),
    s && h('div', { className: 'dx-kpi-hint truncate' }, s));
}
/** A row of tiles, as many columns as tiles (3 or 4). */
const Kpis = (...tiles) => { const t = tiles.filter(Boolean); return h('div', { className: 'dx-kpis' + (t.length === 4 ? ' rn-kpis-4' : '') }, ...t); };
function Card({ title, lead, label, meta, actions, foot, children, flush, className = '' }) {
  return h('section', { className: 'rn-card ' + className, 'aria-label': label || (typeof title === 'string' ? title : undefined) },
    (title || lead || actions) && h('div', { className: 'rn-card-h' },
      lead, title && h('h2', { className: 't' }, title), meta != null && h('span', { className: 'm' }, meta),
      actions && h('div', { className: 'a' }, actions)),
    flush ? children : h('div', { className: 'rn-card-b' }, children),
    foot && h('div', { className: 'rn-card-f' }, foot));
}

// ── usage ──────────────────────────────────────────────────────────────────
//
// Analytics › Usage: what a month's job time cost here and what the same
// minutes cost on GitHub-hosted runners. One month control, a stat strip,
// spend per day, and spend by workflow, repository or label. The control
// plane adds it all up (GET /v1/runners/usage?period=YYYY-MM).

/** The last `n` calendar months as YYYY-MM (UTC), newest first. */
export const lastPeriods = (n, now = Date.now()) => Array.from({ length: n }, (_, i) => {
  const d = new Date(now); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - i);
  return d.toISOString().slice(0, 7);
});
const monthName = (p, long = false) => new Date(`${p}-01T00:00:00Z`).toLocaleString('en-US', { month: long ? 'long' : 'short', year: long ? 'numeric' : undefined, timeZone: 'UTC' });
const utcDay = (t) => new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const BY = [['workflow', 'Workflow', 'by_workflow'], ['repo', 'Repository', 'by_repo'], ['label', 'Label', 'by_label']];

const SPEND = [{ label: 'Platinum', color: 'var(--color-zinc-300)' }, { label: 'GitHub-hosted', color: 'var(--color-zinc-500)', dash: true }];

/** Spend per day: our cost as bars, GitHub-hosted as a dashed line; today stops the line (it is partial). */
function SpendChart({ buckets }) {
  const [ref, w] = useWidth();
  const today = new Date().toISOString().slice(0, 10);
  const days = buckets.filter((b) => b.t.slice(0, 10) <= today);
  const [hi, on] = useHoverBucket(days.length, w);
  const max = nice(Math.max(1e-9, ...days.map((d) => Math.max(d.cost_usd, d.t.slice(0, 10) === today ? 0 : d.hosted_usd))));
  // The axis ends today, like the month so far.
  const iw = w - L - R, ih = H - T - B, bw = iw / Math.max(1, days.length);
  const x = (i) => L + i * bw + bw / 2, y = (v) => T + ih - (v / max) * ih;
  const line = days.filter((d) => d.t.slice(0, 10) !== today).map((d, i) => `${x(i)},${y(d.hosted_usd)}`).join(' ');
  const every = Math.ceil(days.length / Math.max(2, Math.floor(iw / 60)));
  const d = hi != null ? days[hi] : null;
  const partial = d && d.t.slice(0, 10) === today;
  return h('div', { ref, className: 'rn-plot', ...on, role: 'img', 'aria-label': `Spend per day: ${usd(days.reduce((s, d) => s + d.cost_usd, 0))} here, ${usd(days.reduce((s, d) => s + d.hosted_usd, 0))} on GitHub-hosted runners` },
    h(ChartFrame, { w, max, fmtY: (v) => (v ? '$' + (v >= 100 ? Math.round(v) : +v.toFixed(2)) : '0') },
      hi != null && h('rect', { x: L + hi * bw, y: T, width: bw, height: ih, className: 'rn-hi' }),
      ...days.map((d, i) => h('rect', { key: d.t, x: L + i * bw + bw * 0.2, y: y(d.cost_usd), width: bw * 0.6, height: Math.max(0, T + ih - y(d.cost_usd)),
        style: { fill: SPEND[0].color } })),
      line && h('polyline', { fill: 'none', style: { stroke: SPEND[1].color }, strokeWidth: 1.5, strokeDasharray: '4 3', points: line }),
      d && !partial && h('circle', { cx: x(hi), cy: y(d.hosted_usd), r: 3.5, style: { fill: SPEND[1].color }, className: 'rn-dot' }),
      ...days.map((d, i) => (i % every === 0 ? h('text', { key: 'x' + i, x: x(i), y: H - 6, textAnchor: 'middle' }, utcDay(Date.parse(d.t))) : null))),
    d && h(ChartTip, { w, cx: x(hi), title: `${utcDay(Date.parse(d.t))}${partial ? ', so far' : ''}`,
      rows: [['Platinum', SPEND[0].color, usd(d.cost_usd)], ['GitHub-hosted', SPEND[1].color, usd(d.hosted_usd), true], ['Jobs', 'transparent', num(d.jobs)]] }));
}

function UsagePage({ api, ui }) {
  const periods = lastPeriods(3);
  const [period, setPeriod] = useState(periods[0]);
  const [dim, setDim] = useState('workflow');
  const u = usePoll(api, `/v1/runners/usage?period=${period}`, 60_000);
  const head = h(Head, { page: 'usage', actions: h(TimeRangePicker, { ariaLabel: 'Month', value: period, onChange: setPeriod,
    groups: [[{ key: periods[0], label: 'This month' }], periods.slice(1).map((p) => ({ key: p, label: monthName(p, true) }))] }) });
  if (u.err) return h('div', { className: 'rn-page' }, head, h(Failed, { err: u.err }));
  if (!u.data || u.data.period !== period) return h('div', { className: 'rn-page' }, head, h(Frame, { className: 'rn-hint px-4 py-6' }, 'Loading…'));
  const c = u.data.total, current = u.data.current, month = monthName(period, true);
  const [, dimLabel, key] = BY.find(([k]) => k === dim);
  const rows = u.data[key] || [];
  return h('div', { className: 'rn-page' }, head,
    Kpis(
      h(Kpi, { ui, k: current ? 'Spend this month' : `Spend in ${monthName(period)}`, v: usd(c.cost_usd), s: `${num(c.jobs)} jobs, ${num(c.minutes)} min` }),
      h(Kpi, { ui, k: 'On GitHub-hosted runners', v: usd(c.hosted_usd), s: 'Same minutes, same machine size' }),
      h(Kpi, { ui, k: 'Saved', v: usd(Math.max(0, c.saved_usd)), hi: true, s: c.hosted_usd > 0 && c.saved_usd > 0 ? `${Math.round((c.saved_usd / c.hosted_usd) * 100)}% less` : null })),
    h(Card, { title: 'Spend per day', actions: h(Legend, { series: SPEND }) },
      c.jobs ? h(SpendChart, { buckets: u.data.buckets }) : h('div', { className: 'rn-hint py-8 text-center' }, current ? 'No usage this month yet.' : `No usage in ${month}.`)),
    h(Card, { title: 'Spend by', flush: true,
      actions: h(ui.Segmented, { ariaLabel: 'Group spend by', value: dim, onChange: setDim, options: BY.map(([k, label]) => ({ key: k, label })) }) },
      rows.length === 0 ? h('div', { className: 'py-8' }, h(ui.EmptyState, { title: `No usage in ${month}` }))
        : h(Table, { flush: true, heads: [[dimLabel], ['Jobs', 'text-right'], ['Minutes', 'text-right rn-hide-sm'], ['Cost', 'text-right'], ['GitHub-hosted', 'text-right']] },
            rows.map((r) => h('tr', { key: r[dim] },
              td('rn-grow', dim === 'label' ? h('code', { className: 'rn-mono text-zinc-200' }, r.label) : h('span', { className: 'text-zinc-200' }, dim === 'repo' ? r.repo : r.workflow)),
              td('rn-n', num(r.jobs)), td('rn-n rn-dim rn-hide-sm', num(r.minutes)), td('rn-n', usd(r.cost_usd)), td('rn-n rn-dim', usd(r.hosted_usd)))))),
  );
}

// ── tests ──────────────────────────────────────────────────────────────────
//
// Analytics › Tests: what the runner VMs' test reports say (GET
// /v1/runners/tests/summary): the flakiest, most failing and slowest tests,
// each with its last results, and a quarantine switch for admins.

const TEST_DAYS = [[7, '7 days'], [14, '14 days'], [30, '30 days']];
const ms = (n) => (n == null ? '—' : n >= 60_000 ? `${(n / 60_000).toFixed(1)} min` : n >= 1000 ? `${(n / 1000).toFixed(1)} s` : `${Math.round(n)} ms`);
const CELL = { passed: 'var(--color-zinc-600)', failed: '#f87171', skipped: 'var(--color-zinc-800)' };
/** A test's last results, oldest first: one square each, a flaky pass outlined. */
const Strip = (history) => h('span', { className: 'rn-strip', 'aria-hidden': 'true' },
  (history || []).map((c, i) => h('i', { key: i, title: `${c.status}${c.flaky ? ' (flaky)' : ''}`, style: { background: c.flaky ? 'transparent' : CELL[c.status] || CELL.skipped, boxShadow: c.flaky ? 'inset 0 0 0 1px #fbbf24' : undefined } })));
const TESTS_CSS = `
.rn-strip { display: inline-flex; gap: 2px; vertical-align: middle; }
.rn-strip i { width: 5px; height: 12px; display: inline-block; }
`;

function TestsPage({ api, ui, canManage }) {
  const [days, setDays] = useState(14);
  const [tick, setTick] = useState(0);
  const s = useGet(api, `/v1/runners/tests/summary?days=${days}`, [tick]);
  const head = h(Head, { page: 'tests', actions: h(TimeRangePicker, { value: String(days), onChange: (v) => setDays(Number(v)),
    groups: [TEST_DAYS.map(([k, label]) => ({ key: String(k), label: `Last ${label}` }))] }) });
  if (unconfigured(s.err)) return h(NotSetUp, { ui });
  if (s.err) return h('div', { className: 'rn-page' }, head, h(Failed, { err: s.err }));
  if (!s.data) return h('div', { className: 'rn-page' }, head, h(Table, { heads: [['']] }, ui.SkelRows([{ w: 220 }, { w: 80 }, { w: 60, num: true }], 4)));
  const d = s.data, k = d.kpis || {};
  const quarantine = (t, on) => api.put(`/v1/runners/tests/cases/${t.id}/quarantine`, JSON.stringify({ quarantined: on }), { headers: { 'content-type': 'application/json' } }).then(() => setTick((x) => x + 1)).catch(() => {});
  const name = (t) => h('div', { className: 'rn-cell', title: `${t.suite} › ${t.name}` }, h('span', { className: 'p' }, t.name), h('span', { className: 's' }, `${t.suite} / ${short(t.repo)}`));
  const qBtn = (t) => canManage && h(Button, { type: 'button', variant: 'ghost', size: 'sm', onClick: () => quarantine(t, !t.quarantined_at),
    title: t.quarantined_at ? 'Count its failures again' : 'Stop counting its failures' }, t.quarantined_at ? 'Release' : 'Quarantine');
  const list = (title, rows, extra) => h(Card, { title, meta: rows.length ? num(rows.length) : null, flush: true },
    rows.length === 0 ? h('div', { className: 'py-6' }, h(ui.EmptyState, { title: 'None in this window' }))
      : h(Table, { flush: true, heads: [['Test'], ['Last results', 'rn-hide-md'], [extra[0], 'text-right'], ['', 'text-right']] },
          rows.map((t) => h('tr', { key: t.id },
            td('rn-grow', name(t)), td('rn-hide-md', Strip(t.history)),
            td('rn-n', extra[1](t)), td('rn-n', qBtn(t))))));
  return h('div', { className: 'rn-page' },
    h('style', null, TESTS_CSS), head,
    Kpis(
      h(Kpi, { ui, k: 'Results', v: num(k.results || 0), s: `${num(k.tests || 0)} tests` }),
      h(Kpi, { ui, k: 'Failed', v: num(k.failed || 0), s: k.results ? pct((k.failed || 0) / k.results) : null }),
      h(Kpi, { ui, k: 'Flaky', v: num(k.flaky || 0), hi: (k.flaky || 0) > 0, s: `${num(k.quarantined || 0)} quarantined` })),
    list('Flakiest', d.flakiest || [], ['Flake score', (t) => (t.score ?? 0).toFixed(2)]),
    list('Failing', d.failing || [], ['Failures', (t) => `${num(t.window_fails || 0)} of ${num(t.window_runs || 0)}`]),
    list('Slowest', d.slowest || [], ['p95', (t) => ms(t.p95_ms)]),
  );
}

// ── billing ────────────────────────────────────────────────────────────────
//
// Settings › Billing: this month's runner spend. Runner VMs are ordinary
// sandboxes of the org, so the bill itself (credits, invoices, the card)
// is the organization's Billing page; this one says what runners add to it.

function BillingPage({ api, ui }) {
  const period = lastPeriods(1)[0];
  const u = usePoll(api, `/v1/runners/usage?period=${period}`, 60_000);
  const openBilling = () => { if (typeof window !== 'undefined') window.location.hash = 'billing'; };
  const head = h(Head, { page: 'billing', actions: h(Button, { type: 'button', variant: 'secondary', onClick: openBilling }, 'Open organization billing') });
  if (u.err) return h('div', { className: 'rn-page' }, head, h(Failed, { err: u.err }));
  if (!u.data) return h('div', { className: 'rn-page' }, head, h(Frame, { className: 'rn-hint px-4 py-6' }, 'Loading…'));
  const c = u.data.total;
  return h('div', { className: 'rn-page' }, head,
    Kpis(
      h(Kpi, { ui, k: 'Runner spend this month', v: usd(c.cost_usd), s: `${num(c.minutes)} job minutes` }),
      h(Kpi, { ui, k: 'On GitHub-hosted runners', v: c.jobs ? usd(c.hosted_usd) : null }),
      h(Kpi, { ui, k: 'Saved', v: c.jobs ? usd(Math.max(0, c.saved_usd)) : null, hi: true })),
    h(Card, { title: 'Spend by label', meta: monthName(period, true), flush: true,
      foot: 'Runner VMs are billed as sandboxes of this organization, per second, from its credits. Invoices, payments and spend limits are on the organization\'s Billing page.' },
      u.data.by_label.length === 0 ? h('div', { className: 'rn-hint px-4 py-6' }, 'No usage this month yet.')
        : h(Table, { flush: true, heads: [['Machine'], ['Jobs', 'text-right'], ['Minutes', 'text-right rn-hide-sm'], ['Cost', 'text-right'], ['GitHub-hosted', 'text-right']] },
            u.data.by_label.map((l) => h('tr', { key: l.label },
              td('rn-grow', h('div', { className: 'rn-cell' }, h('span', { className: 'p' }, labelShort(l.label)), h('span', { className: 's font-mono' }, l.label))),
              td('rn-n', num(l.jobs)), td('rn-n rn-dim rn-hide-sm', num(l.minutes)),
              td('rn-n', usd(l.cost_usd)), td('rn-n rn-dim', usd(l.hosted_usd)))))),
  );
}

// ── rightsize ──────────────────────────────────────────────────────────────
//
// The machine each job should ask for, from what its runs used: one row per
// (repository, workflow, job, label) over 14 days, judged on its worst run,
// savings first. A row opens the newest run's Resources page: CPU and memory
// over the job. The control plane does the sums (GET /v1/runners/rightsize).

const GiB = 1024 ** 3;
const f1 = (x) => (x >= 10 ? x.toFixed(0) : x.toFixed(1));
const gb = (b) => (b == null ? '—' : `${f1(b / GiB)} GB`);
const sizeOf = (label) => Number(/-(\d+)vcpu-/.exec(label || '')?.[1]) || null;
const signedUsd = (n) => `${n < 0 ? '−' : '+'}$${Math.abs(n).toFixed(2)}`;
const HINT_TAG = { downsize: 'Too big', upsize: 'Too small', ok: 'Right-sized', unknown: 'Not enough data' };
/** The VM's real vCPUs (above the label's when the VM had more). */
const cpuOf = (g) => Math.max(g.hint.vcpu, g.hint.guest_vcpu || 0);
/** Savings first (most saved at the top), then suggestions that cost more, then the rest. */
const rank = (g) => (g.monthly_usd == null ? 1e9 : g.monthly_usd);

const RS_CSS = `
.rs-bar { display: block; width: 48px; height: 2px; background: var(--color-zinc-800); position: relative; margin-left: auto; margin-top: 4px; }
.rs-bar i { position: absolute; left: 0; top: 0; bottom: 0; background: var(--color-zinc-500); }
.rs-bar.hot i { background: var(--color-zinc-100); }
.rs-sug { color: var(--color-zinc-100); border-color: var(--color-zinc-500); }
.rs-hint { display: flex; gap: 10px; align-items: center; padding: 10px 14px; border: 1px solid var(--color-zinc-800); font-size: 13px; color: var(--color-zinc-300); flex-wrap: wrap; }
.rs-hint b { color: var(--color-zinc-100); font-weight: 600; white-space: nowrap; }
.rs-hint .rn-push { margin-left: auto; }
.mx-chart { position: relative; }
.mx-chart h3 { font: 500 13px var(--font-sans); color: var(--color-zinc-200); margin: 0 0 8px; }
.mx-chart svg { display: block; width: 100%; overflow: visible; }
.mx-chart text { font: 400 10px var(--font-mono); fill: var(--color-zinc-500); }
.mx-tip { position: absolute; top: 24px; pointer-events: none; background: var(--color-zinc-950); border: 1px solid var(--color-zinc-700); padding: 5px 8px; font: 11.5px/1.5 var(--font-mono); color: var(--color-zinc-200); white-space: nowrap; z-index: 2; }
.mx-tip .m { color: var(--color-zinc-500); }
`;
const Bar = (v, hot) => h('span', { className: 'rs-bar' + (hot ? ' hot' : ''), 'aria-hidden': 'true' }, h('i', { style: { width: `${Math.max(0, Math.min(1, v)) * 100}%` } }));

function RightsizePage({ api, ui, job }) {
  const [show, setShow] = useState('change');
  const [open, setOpen] = useState(job || null);
  const close = () => { setOpen(null); if (job) goRunners('rightsize'); };
  const r = usePoll(api, '/v1/runners/rightsize', 120_000);
  const head = h(Head, { page: 'rightsize' });
  const sheet = open && h(ResourcesDrawer, { key: open, api, ui, job: open, onClose: close });
  if (unconfigured(r.err)) return h(NotSetUp, { ui });
  if (r.err) return h('div', { className: 'rn-page' }, sheet, head, h(Failed, { err: r.err }));
  if (!r.data) return h('div', { className: 'rn-page' }, sheet, head, h(Table, { heads: [['']] }, ui.SkelRows([{ w: 220 }, { w: 60 }, { w: 60, num: true }, { w: 80 }], 5)));
  const judged = r.data.groups.filter((g) => g.hint.kind !== 'unknown');
  if (!judged.length) return h('div', { className: 'rn-page' }, sheet, head, h(Frame, { className: 'py-12' }, h(ui.EmptyState, {
    art: rackArt(ui), title: 'Not enough data yet',
    hint: r.data.groups.length ? 'Suggestions appear once a job has run for a couple of minutes.' : 'Suggestions appear after a job runs on Platinum. CPU and memory are read while it runs.',
  })));
  const all = [...judged].sort((a, b) => rank(a) - rank(b) || (b.p95_cpu ?? 0) / (cpuOf(b) || 1) - (a.p95_cpu ?? 0) / (cpuOf(a) || 1));
  const moves = all.filter((g) => sizeOf(g.hint.suggest));
  const rows = show === 'change' && moves.length ? moves : all;
  const saving = all.reduce((s, g) => s + (g.monthly_usd != null && g.monthly_usd < 0 ? -g.monthly_usd : 0), 0);
  const down = all.filter((g) => g.hint.kind === 'downsize').length, up = all.filter((g) => g.hint.kind === 'upsize').length;
  return h('div', { className: 'rn-page' }, sheet, h('style', null, RS_CSS), head,
    Kpis(
      h(Kpi, { ui, k: 'Possible savings', v: saving > 0 ? `${usd(saving)}/mo` : '$0', hi: saving > 0, s: `At the last ${r.data.days} days' pace` }),
      h(Kpi, { ui, k: 'Too big', v: num(down) }),
      h(Kpi, { ui, k: 'Too small', v: num(up) }),
      h(Kpi, { ui, k: 'Right-sized', v: num(all.length - down - up) })),
    h(Card, {
      title: 'Jobs', meta: num(rows.length), flush: true,
      actions: moves.length > 0 && moves.length < all.length && h(ui.Segmented, { ariaLabel: 'Show', value: show, onChange: setShow,
        options: [{ key: 'change', label: 'Needs a change' }, { key: 'all', label: 'All jobs' }] }),
      foot: `The smallest machine that covers the job's peak with a quarter to spare. Sampled every ${Math.round(r.data.sample_ms / 1000)} s over ${r.data.days} days; memory includes page cache, so it reads high.`,
    },
      h(Table, { flush: true, heads: [['Job'], ['CPU p95', 'text-right rn-hide-sm'], ['Memory peak', 'text-right rn-hide-sm'], ['Machine'], ['Monthly', 'text-right'], ['', 'text-right rn-hide-sm']] },
        rows.map((g) => {
          const cores = cpuOf(g);
          const cpuFrac = g.p95_cpu != null && cores ? g.p95_cpu / cores : null;
          const memFrac = g.peak_mem_bytes != null && g.hint.ram_bytes ? g.peak_mem_bytes / g.hint.ram_bytes : null;
          const to = sizeOf(g.hint.suggest), from = sizeOf(g.label);
          return h('tr', { key: `${g.repo}|${g.workflow}|${g.name}|${g.label}`, className: 'rh-row' + (g.latest_job_id ? ' cursor-pointer' : ''),
            title: g.hint.message, onClick: () => g.latest_job_id && setOpen(g.latest_job_id) },
            td('rn-grow', h('div', { className: 'rh-title-line' }, g.name),
              Meta(g.workflow, short(g.repo), `${num(g.runs)} run${g.runs === 1 ? '' : 's'}`)),
            td('rn-n rn-hide-sm', g.p95_cpu == null ? '—' : `${f1(g.p95_cpu)} of ${cores}`, cpuFrac != null && Bar(cpuFrac, cpuFrac > 0.85)),
            td('rn-n rn-hide-sm', gb(g.peak_mem_bytes), memFrac != null && Bar(memFrac, memFrac > 0.9)),
            td('', to ? h('span', { className: 'rn-sug' }, `${from ?? '?'} vCPU`, h('span', { className: 'ar', 'aria-label': 'to' }, '→'), h('span', { className: 'to' }, `${to} vCPU`))
              : h('span', { className: 'rn-sug' }, `${from ?? '?'} vCPU`, h('span', { className: 'rn-dim' }, 'fits'))),
            td('rn-n' + (g.monthly_usd != null && g.monthly_usd < 0 ? '' : ' rn-dim'), g.monthly_usd == null ? '—' : signedUsd(g.monthly_usd)),
            td('rn-n rn-hide-sm', h('span', { onClick: (e) => e.stopPropagation() }, ui.CopyButton && h(ui.CopyButton, { value: `runs-on: ${g.hint.suggest || g.label}` }))));
        }))),
  );
}

/** One series over a job: area under the line, a dashed ceiling, a crosshair with the value. */
function MxChart({ title, points, y, max, fmt, ceiling, t0, t1, hover, onHover }) {
  const [ref, w] = useWidth();
  const HH = 120, PL = 56;
  const span = Math.max(1, t1 - t0);
  const x = (t) => PL + ((t - t0) / span) * (w - PL);
  const top = Math.max(max, ceiling?.v || 0, 1e-9);
  const yy = (v) => HH - (Math.min(v, top) / top) * (HH - 8);
  let d = '', prev = null;
  for (const p of points) {
    const v = y(p);
    if (v == null) { prev = null; continue; }
    d += `${prev == null || p.t - prev > 3 * 30_000 ? 'M' : 'L'}${x(p.t).toFixed(1)},${yy(v).toFixed(1)}`;
    prev = p.t;
  }
  const area = d.split('M').filter(Boolean).map((seg) => { const pts = seg.split('L'); return `M${pts[0].split(',')[0]},${HH}L${pts.join('L')}L${pts.at(-1).split(',')[0]},${HH}Z`; }).join('');
  const near = hover == null ? null : points.reduce((a, p) => (!a || Math.abs(p.t - hover) < Math.abs(a.t - hover) ? p : a), null);
  const clock = (t) => new Date(t).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  return h('div', { className: 'mx-chart', ref },
    h('h3', null, title),
    h('svg', { height: HH + 18, viewBox: `0 0 ${w} ${HH + 18}`, role: 'img', 'aria-label': `${title}: peak ${fmt(max)}`,
      onPointerMove: (e) => { const r = e.currentTarget.getBoundingClientRect(); const px = e.clientX - r.left; onHover(px < PL ? null : t0 + ((px - PL) / (w - PL)) * span); },
      onPointerLeave: () => onHover(null) },
      [0, 0.5, 1].map((f) => h('g', { key: f }, h('line', { x1: PL, x2: w, y1: yy(f * top), y2: yy(f * top), stroke: 'var(--color-zinc-900)' }),
        h('text', { x: PL - 8, y: yy(f * top) + 3.5, textAnchor: 'end' }, fmt(f * top)))),
      ceiling && h(React.Fragment, null, h('line', { x1: PL, x2: w, y1: yy(ceiling.v), y2: yy(ceiling.v), stroke: 'var(--color-zinc-600)', strokeDasharray: '4 4' }),
        h('text', { x: w, y: yy(ceiling.v) - 4, textAnchor: 'end' }, ceiling.label)),
      h('path', { d: area, fill: 'var(--color-zinc-300)', opacity: 0.08 }),
      h('path', { d, fill: 'none', stroke: 'var(--color-zinc-200)', strokeWidth: 1.5 }),
      h('text', { x: PL, y: HH + 14 }, clock(t0)), h('text', { x: w, y: HH + 14, textAnchor: 'end' }, clock(t1)),
      near && y(near) != null && h('g', null, h('line', { x1: x(near.t), x2: x(near.t), y1: 0, y2: HH, stroke: 'var(--color-zinc-500)' }),
        h('rect', { x: x(near.t) - 3, y: yy(y(near)) - 3, width: 6, height: 6, fill: 'var(--color-zinc-100)' }))),
    near && y(near) != null && h('div', { className: 'mx-tip', style: { left: Math.min(x(near.t) + 10, w - 160) } },
      h('div', { className: 'm' }, clock(near.t)), h('div', null, fmt(y(near)))));
}

/** One job's CPU, memory and disk over its run, its peaks and the machine it should ask for. */
/** The GitHub button every Runners sheet uses: the accent button, the real GitHub mark, a new tab. */
const GithubButton = (ui, href) => href && h(Button, { type: 'button', variant: 'accent', onClick: () => window.open(href, '_blank', 'noopener,noreferrer') },
  ui.Ico?.github?.(), 'Open on GitHub', h('span', { className: 'sr-only' }, '(opens in a new tab)'));

/** One job's CPU, memory and disk over its run, its peaks and the machine it should ask for, in a sheet over Rightsize. */
function ResourcesDrawer({ api, ui, job, onClose }) {
  const [hover, setHover] = useState(null);
  const [tick, setTick] = useState(0);
  const r = useGet(api, `/v1/runners/jobs/${job}/resources`, [tick]);
  const running = r.data && r.data.job.status !== 'completed';
  // A running job refreshes; a finished one is final.
  useEffect(() => { if (!running) return; const t = setInterval(() => setTick((x) => x + 1), 15_000); return () => clearInterval(t); }, [running]);
  const j = r.data?.job;
  const drawer = (body) => h(ui.Drawer, {
    title: j?.name || 'Job resources', subtitle: j ? [j.workflow, short(j.repo), labelShort(j.label)].filter(Boolean).join(' / ') : null,
    onClose, width: '880px',
  }, h('style', null, RS_CSS), body);
  if (r.err) return drawer(h(Failed, { err: r.err }));
  if (!r.data) return drawer(h('div', { className: 'rn-hint' }, 'Loading…'));
  const { vm, points, hint: hn } = r.data;
  const t0 = Math.min(points[0]?.t ?? Infinity, j.started_at ? Date.parse(j.started_at) : Infinity);
  const t1 = Math.max((points.at(-1)?.t ?? 0) + (vm?.sample_ms || 0), j.completed_at ? Date.parse(j.completed_at) : 0);
  const has = points.length > 0 && Number.isFinite(t0);
  const vcpu = vm ? Math.max(vm.vcpu, vm.guest_vcpu || 0) : 0;
  const mems = points.map((p) => p.mem).filter((m) => m != null), disks = points.map((p) => p.disk).filter((m) => m != null);
  const state = j.status === 'completed' ? (j.conclusion === 'success' ? 'ok' : 'fail') : 'running';
  return drawer(h('div', { className: 'rn-page rn-sheet' },
    h('div', { className: 'rd-sum' }, StateBadge(state),
      j.started_at && h('span', { className: 'rd-big tabular-nums' }, dur((j.completed_at ? Date.parse(j.completed_at) : Date.now()) - Date.parse(j.started_at))),
      h('span', { className: 'rn-push' }, GithubButton(ui, j.html_url))),
    h('div', { className: 'dx-kpis' },
      h(Kpi, { ui, k: 'Peak CPU', v: vm?.peak_cpu != null ? `${f1(vm.peak_cpu)} of ${vcpu} vCPU` : null, s: vm && vcpu > vm.vcpu ? `Billed as ${vm.vcpu} vCPU` : null }),
      h(Kpi, { ui, k: 'Peak memory', v: vm?.peak_mem_bytes != null ? `${gb(vm.peak_mem_bytes)} of ${gb(vm.ram_bytes)}` : null }),
      h(Kpi, { ui, k: 'Samples', v: num(points.length), s: vm ? `Every ${vm.sample_ms / 1000} s` : null })),
    h('div', { className: 'rs-hint', role: 'status' }, h('b', null, HINT_TAG[hn.kind]), h('span', null, hn.message),
      hn.suggest && h('span', { className: 'rn-push' }, ui.CopyButton && h(ui.CopyButton, { value: `runs-on: ${hn.suggest}` }))),
    !has ? h(Frame, { className: 'py-10' }, h(ui.EmptyState, { title: 'No samples for this job', hint: running ? 'Samples appear while the job runs.' : 'It ran before resources were recorded, or too briefly to sample.' }))
      : h(Card, { title: 'Over the job', foot: 'Memory is the VM\'s memory on the host, page cache included, so it reads higher than the job\'s own.' },
          h('div', { className: 'flex flex-col gap-5' },
          h(MxChart, { title: 'CPU (vCPUs busy)', points, y: (p) => p.cpu, max: Math.max(...points.map((p) => p.cpu)), fmt: (v) => f1(v), ceiling: vcpu ? { v: vcpu, label: `${vcpu} vCPU` } : null, t0, t1, hover, onHover: setHover }),
          mems.length > 0 && h(MxChart, { title: 'Memory', points, y: (p) => p.mem, max: Math.max(...mems), fmt: gb, ceiling: vm ? { v: vm.ram_bytes, label: gb(vm.ram_bytes) } : null, t0, t1, hover, onHover: setHover }),
          disks.length > 0 && h(MxChart, { title: 'Disk in use', points, y: (p) => p.disk, max: Math.max(...disks), fmt: gb, t0, t1, hover, onHover: setHover }))),
  ));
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
  // The CI runners' old label prefix (runners/labels.ts still accepts it).
  const m = /^vul[c]an-(.+)$/.exec(v);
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

function MigratePage({ ui }) {
  const [yaml, setYaml] = useState(SAMPLE_WORKFLOW);
  const [vcpu, setVcpu] = useState(4);
  const res = useMemo(() => convertWorkflow(yaml, vcpu), [yaml, vcpu]);
  const changed = new Set(res.changes.map((c) => c.line)), skipped = new Map(res.skipped.map((s) => [s.line, s]));
  const prompt = `In every workflow under .github/workflows, change runs-on from GitHub-hosted Ubuntu labels to Platinum runners: ubuntu-latest and ubuntu-24.04 become platinum-${vcpu}vcpu-ubuntu-2404, ubuntu-22.04 becomes platinum-${vcpu}vcpu-ubuntu-2204, ubuntu-*-arm becomes the matching -arm label, and ubuntu-latest-N-cores becomes platinum-Nvcpu-ubuntu-2404. Leave macOS and Windows jobs alone. Open one pull request.`;
  const moved = `${res.changes.length} ${res.changes.length === 1 ? 'job moves' : 'jobs move'}`;
  return h('div', { className: 'rn-page' },
    h(Head, { page: 'migrate' }),
    h('div', { className: 'rn-tb' },
      h('span', { className: 'rn-count', id: 'rn-mig-size' }, 'Default machine'),
      h(ui.Segmented, { ariaLabel: 'Default machine', value: String(vcpu), onChange: (v) => setVcpu(Number(v)), options: SIZES.map((s) => ({ key: String(s), label: `${s} vCPU` })) })),
    h('div', { className: 'rn-split' },
      h('section', { 'aria-label': 'Your workflow' },
        h('div', { className: 'rn-card-h' }, h('h2', { className: 't' }, 'Your workflow'), h('span', { className: 'm' }, '.github/workflows/*.yml')),
        h('textarea', { className: 'rn-code', value: yaml, spellCheck: false, onChange: (e) => setYaml(e.target.value), 'aria-label': 'Workflow YAML' })),
      h('section', { 'aria-label': 'On Platinum' },
        h('div', { className: 'rn-card-h' }, h('h2', { className: 't' }, 'On Platinum'),
          h('span', { className: 'm' }, res.skipped.length ? `${moved}, ${res.skipped.length} ${res.skipped.length === 1 ? 'stays' : 'stay'}` : moved),
          h('div', { className: 'a' }, ui.CopyButton && h(ui.CopyButton, { value: res.yaml, label: 'Copy YAML' }))),
        h('div', { className: 'rn-diff' }, res.yaml.split('\n').map((l, i) => h('div', {
          key: i, className: changed.has(i) ? 'ch' : skipped.has(i) ? 'sk' : '', title: skipped.get(i)?.why,
        }, l || ' '))))),
    res.skipped.length > 0 && h(Card, { title: 'Stays on GitHub', meta: num(res.skipped.length), flush: true },
      h('div', { className: 'rn-set' }, res.skipped.map((s) => h('div', { key: s.line, className: 'rn-set-row' },
        h('div', { className: 'l' }, h('b', { className: 'rn-mono' }, s.value), h('span', null, s.why.charAt(0).toUpperCase() + s.why.slice(1) + '.')),
        h('span', { className: 'rn-count' }, `Line ${s.line + 1}`))))),
    h(Card, { title: 'Or hand it to your coding agent', actions: ui.CopyButton && h(ui.CopyButton, { value: prompt, label: 'Copy prompt' }) },
      h('div', { className: 'text-[12.5px] text-zinc-400 leading-relaxed' }, prompt)),
  );
}
