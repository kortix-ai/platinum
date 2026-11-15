// @ts-nocheck — React.createElement port matching the dashboard's untyped
// style (see page.tsx header). Strict types come in the redesign pass.
'use client';


// ── Runners: GitHub Actions jobs on Platinum runner VMs ─────────────────────
// Reads /v1/runners: run history (list, summary, facets, one run), the
// controller's runner VMs and spawn failures, the label catalog with 7-day
// use, the org's repositories, and performance. Shown when the deployment has
// a runner GitHub App (me.features.runnersEnabled).
//
// Only pages with a backend are here. Logs, usage and billing, tests,
// rightsizing, cache and sticky disks come with their own endpoints.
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

// ── the tab ────────────────────────────────────────────────────────────────

const PAGES = [['runs', 'Runs'], ['live', 'Live'], ['labels', 'Labels'], ['repositories', 'Repositories'], ['performance', 'Performance']];

export function RunnersTab({ api, me, ui }) {
  const [page, setPage] = useState(() => {
    if (typeof window === 'undefined') return 'runs';
    try { const p = localStorage.getItem('pt.runners.page'); return PAGES.some(([k]) => k === p) ? p : 'runs'; } catch { return 'runs'; }
  });
  const go = (p) => { setPage(p); try { localStorage.setItem('pt.runners.page', p); } catch {} };
  const [linked, setLinked] = useState(0);
  useInstallCallback(api, ui, () => { go('repositories'); setLinked((n) => n + 1); });
  const canManage = me?.role === 'admin' || me?.orgRole === 'owner' || me?.orgRole === 'admin';
  const props = { api, ui, canManage, linked };
  return h('div', null,
    h('style', null, CSS),
    h('nav', { className: 'rn-tabs', 'aria-label': 'Runners' },
      PAGES.map(([k, n]) => h('button', {
        key: k, type: 'button', className: 'rn-tab' + (page === k ? ' on' : ''), 'aria-current': page === k ? 'page' : undefined, onClick: () => go(k),
      }, n))),
    page === 'runs' && h(RunsPage, props),
    page === 'live' && h(LivePage, props),
    page === 'labels' && h(LabelsPage, props),
    page === 'repositories' && h(ReposPage, props),
    page === 'performance' && h(PerformancePage, props),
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
  const r = d.data?.run;
  const title = r ? r.workflow : d.data?.workflow || 'Run';
  const longest = Math.max(1, ...(d.data?.jobs || []).map((j) => j.timeline.reduce((a, s) => a + s.ms, 0)));
  return h(ui.Drawer, { title, subtitle: r?.title || d.data?.repo, onClose, width: '640px' },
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
      h(Table, { heads: [[''], ['Job'], ['Machine', 'rn-hide-sm'], ['Queue', 'text-right'], ['Duration', 'text-right']] },
        d.data.jobs.map((j) => h('tr', { key: j.id },
          td('', Glyph(j.state)),
          td('rn-grow', h('span', { className: 'text-zinc-200', title: j.waiting || undefined }, j.name)),
          td('rn-hide-sm rn-dim', j.machine || j.label),
          td('rn-n rn-dim', dur(j.queue_ms)), td('rn-n', dur(j.duration_ms))))),
      d.data.jobs.some((j) => j.waiting) && h('div', { className: 'rn-hint' }, d.data.jobs.find((j) => j.waiting).waiting),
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

// ── charts (drawn at the container's width, so text never scales) ──────────

function useWidth() {
  const ref = useRef(null);
  const [w, setW] = useState(600);
  useEffect(() => {
    if (!ref.current || typeof ResizeObserver === 'undefined') return;
    const o = new ResizeObserver(([e]) => setW(Math.max(280, Math.floor(e.contentRect.width))));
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

function LivePage({ api, ui }) {
  const [tick, setTick] = useState(0);
  useEffect(() => { const t = setInterval(() => setTick((x) => x + 1), 10_000); return () => clearInterval(t); }, []);
  const vms = useGet(api, '/v1/runners/vms', [tick]);
  const fails = useGet(api, '/v1/runners/spawn-failures', [tick]);
  if (unconfigured(vms.err)) return h(NotSetUp, { ui });
  if (vms.err) return h(Failed, { err: vms.err });
  const all = vms.data?.vms || [];
  const live = all.filter((v) => LIVE.has(v.state)), past = all.filter((v) => !LIVE.has(v.state));
  const now = Date.now();
  const busy = live.filter((v) => v.state === 'busy').length;
  return h('div', { className: 'rn-page' },
    h('div', { className: 'rn-row' }, h('div', { className: 'rn-h2' }, 'Running now'),
      vms.data && h('span', { className: 'rn-hint' }, `${busy} running a job · ${live.length - busy} starting or idle`)),
    !vms.data ? h(Table, { heads: [['']] }, ui.SkelRows([{ w: 14 }, { w: 90 }, { w: 80 }, { w: 200 }, { w: 50, num: true }], 3))
      : live.length === 0 ? h('div', { className: 'frame py-8' }, h(ui.EmptyState, { title: 'No runner VMs right now', hint: 'A runner VM shows here while it starts, runs a job or waits for one.' }))
      : h(Table, { heads: [[''], ['Label'], ['Repository', 'rn-hide-sm'], ['Runner'], ['Job', 'text-right rn-hide-sm'], ['Up', 'text-right']] },
          live.map((v) => h('tr', { key: v.runner_name },
            td('', Glyph(v.state)), td('', Tag(labelShort(v.label))), td('rn-hide-sm', Tag(short(v.repo))),
            td('rn-grow', h('code', { className: 'text-[12px] text-zinc-300' }, v.runner_name), ' ', h('span', { className: 'rn-dim' }, G[v.state]?.[1] || v.state)),
            td('rn-n rn-dim rn-hide-sm', v.job_id ?? '—'), td('rn-n', dur(now - Date.parse(v.created_at)))))),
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
            td('rn-n', '$' + l.price_per_minute_usd.toFixed(4)),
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
  const toggle = (r) => { setBusy(r.full_name); api.patch(`/v1/runners/repos/${r.full_name}`, { enabled: !r.enabled }).then(() => setTick((x) => x + 1)).catch(() => {}).finally(() => setBusy('')); };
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
      : h(Table, { heads: [['Repository'], ['Visibility', 'rn-hide-sm'], ['Jobs, 7d', 'text-right'], ['Last job', 'text-right rn-hide-sm'], ['Enabled', 'text-right']] },
          shown.map((r) => h('tr', { key: r.full_name, className: r.installation_id === null ? 'rn-dim' : '' },
            td('rn-grow', h('span', { className: r.installation_id === null ? '' : 'text-zinc-200' }, r.full_name),
              r.installation_id === null && h('span', { className: 'rn-dim' }, ' · no longer granted')),
            td('rn-dim rn-hide-sm', r.private ? 'Private' : 'Public'),
            td('rn-n' + (r.jobs_7d ? '' : ' rn-dim'), num(r.jobs_7d || 0)),
            td('rn-n rn-dim rn-hide-sm', ago(r.last_job_at)),
            td('rn-n', h('button', {
              type: 'button', className: 'rn-switch', role: 'switch', 'aria-checked': r.enabled, 'aria-label': `Run ${r.full_name} on Platinum`,
              disabled: !canManage || busy === r.full_name || (r.installation_id === null && !r.enabled), onClick: () => toggle(r),
            }))))),
    shown.some((r) => r.enabled && !r.jobs_7d) && h('div', { className: 'rn-hint' },
      'An enabled repository with no jobs this week still runs elsewhere: point its jobs at a label from Labels.'),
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
