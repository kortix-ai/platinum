// /admin → GEO (app/admin/admin-geo.tsx, lib/geo-admin.ts): which weeks the tiles compare, the changes they show,
// questions won and lost, the trend rows, and what the section renders from a real-shaped two-week report.
// node:test like the other web tests.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import GeoView, { GeoReportView } from '../app/admin/admin-geo';
import {
  deltaLabel, engineOrder, engineRows, isGeoReport, kpis, newQueries, pickWeeks, trendEngines, trendRows, weekRange, wonLost,
  type GeoWeek,
} from '../lib/geo-admin';

const here = import.meta.dirname;

const week = (o: Partial<GeoWeek> & { week: string; from: string; to: string }): GeoWeek => ({
  complete: true, panel_size: 26,
  ai: { engines: {}, named_questions: [], rivals: [], answers: 0, named: 0 },
  search: { impressions: 0, clicks: 0, nonbrand_impressions: 0, nonbrand_clicks: 0, queries: {}, clusters: {} },
  pages: { live: 0, indexed: 0, not_indexed: [], shipped: [], went_live: [], judged: [] },
  spend_usd: 0, needs_person: [], ...o,
});

// Shaped like the real 2026-W46 / W47 pushes (Company repo platinum-geo, `pgeo weekly --week 2026-W47`).
const W46 = week({
  week: '2026-W46', from: '2026-11-09', to: '2026-11-15',
  ai: { engines: { anthropic: { answers: 36, named: 2, cited: 0 }, perplexity: { answers: 36, named: 0, cited: 0 } },
    named_questions: ['Which sandbox providers use microVMs?'], rivals: [['E2B', 47]], answers: 72, named: 2 },
  search: { impressions: 7, clicks: 4, nonbrand_impressions: 1, nonbrand_clicks: 0, queries: { 'sbx rename sandbox': 1 }, clusters: {} },
});
const W47 = week({
  week: '2026-W47', from: '2026-11-16', to: '2026-11-22',
  ai: {
    engines: {
      anthropic: { answers: 231, named: 8, cited: 0 }, 'chatgpt-ui': { answers: 278, named: 3, cited: 1 },
      'google-aio': { answers: 307, named: 1, cited: 1 }, perplexity: { answers: 199, named: 0, cited: 0 },
    },
    named_questions: ['Daytona SDK, cheaper or self-hostable?', 'Persistent volumes mounted into many sandboxes?', 'Which sandbox providers use microVMs?', 'Fourth'],
    rivals: [['Firecracker', 713], ['E2B', 708]], answers: 1015, named: 12,
  },
  search: {
    impressions: 26, clicks: 2, nonbrand_impressions: 10, nonbrand_clicks: 0,
    queries: { 'cloud hypervisor vs firecracker': 6, 'firecracker vs cloud hypervisor': 3, 'sbx rename sandbox': 1 },
    clusters: { 'isolation-tech': { impressions: 9, clicks: 0, position: 5.1 } },
  },
  pages: {
    live: 18, indexed: 4, went_live: ['agent-substrate', 'nvidia-openshell-alternatives'], judged: [],
    not_indexed: [{ slug: 'e2b-alternative', state: 'URL is unknown to Google', days_live: 5 }],
    shipped: [{ slug: 'nvidia-openshell-alternatives', lever: 'blog-post', status: 'live', pr: 'https://github.com/kortix-ai/platinum/pull/3651' }],
  },
  spend_usd: 32.96, month_usd: 60.96, cap_usd: 150,
  needs_person: ['Google AI Overview: 91 answers failed this week'],
});
const W48_RUNNING = week({ week: '2026-W48', from: '2026-11-23', to: '2026-11-29', complete: false,
  ai: { engines: { 'chatgpt-ui': { answers: 26, named: 1, cited: 0 } }, named_questions: ['Fourth'], rivals: [], answers: 26, named: 1 },
  needs_person: ['Perplexity: 33 answers failed this week'] });

describe('which weeks the panel compares', () => {
  test('the newest complete week against the complete one before; the running week apart', () => {
    const p = pickWeeks([W48_RUNNING, W46, W47]);
    assert.equal(p.current?.week, '2026-W47');
    assert.equal(p.previous?.week, '2026-W46');
    assert.equal(p.running?.week, '2026-W48');
    assert.equal(pickWeeks([W46, W47]).running, null);
  });

  test('before any week completes only the running week shows; no weeks, nothing', () => {
    assert.deepEqual(pickWeeks([W48_RUNNING]), { current: null, previous: null, running: W48_RUNNING });
    assert.deepEqual(pickWeeks([]), { current: null, previous: null, running: null });
  });
});

describe('tiles and tables', () => {
  test('tiles show this week with the change against the week before', () => {
    const k = Object.fromEntries(kpis(W47, W46).map((x) => [x.id, x]));
    assert.equal(k.questions.value, '4 / 26');
    assert.equal(k.questions.delta, 3);
    assert.equal(k.impressions.delta, 9);
    assert.equal(k.clicks.delta, 0);
    assert.equal(k.indexed.value, '4 / 18');
    assert.equal(k.spend.sub, 'month $60.96 of $150.00 cap');
    assert.equal(kpis(W47, null)[0].delta, null);
  });

  test('change labels', () => {
    assert.deepEqual([deltaLabel(3), deltaLabel(-2), deltaLabel(0), deltaLabel(null), deltaLabel(32.96, true)], ['+3', '−2', '=', '', '+$32.96']);
  });

  test('won and lost questions; no week before counts every named question as won', () => {
    assert.deepEqual(wonLost(W47, W46).won, ['Daytona SDK, cheaper or self-hostable?', 'Fourth', 'Persistent volumes mounted into many sandboxes?']);
    assert.deepEqual(wonLost(W47, W46).lost, []);
    assert.deepEqual(wonLost(W46, W47).lost.length, 3);
    assert.equal(wonLost(W47, null).won.length, 4);
  });

  test('engines in table order, the week before beside each; unknown ids after the four', () => {
    assert.deepEqual(engineRows(W47, W46).map((r) => r.id), ['chatgpt-ui', 'google-aio', 'anthropic', 'perplexity']);
    assert.deepEqual(engineRows(W47, W46).find((r) => r.id === 'anthropic')?.prev, { answers: 36, named: 2, cited: 0 });
    assert.equal(engineRows(W47, W46).find((r) => r.id === 'chatgpt-ui')?.prev, null);
    assert.deepEqual(engineOrder(['zeta', 'perplexity', 'alpha']), ['perplexity', 'alpha', 'zeta']);
  });

  test('new non-brand queries are the ones the week before lacked, by impressions', () => {
    assert.deepEqual(newQueries(W47, W46), [['cloud hypervisor vs firecracker', 6], ['firecracker vs cloud hypervisor', 3]]);
  });

  test('trend: one row per week oldest first, named rates in percent, the running week starred', () => {
    const rows = trendRows([W48_RUNNING, W46, W47]);
    assert.deepEqual(rows.map((r) => r.label), ['W46', 'W47', 'W48*']);
    assert.equal(rows[1].anthropic, 3.5);
    assert.equal(rows[0]['chatgpt-ui'], undefined);
    assert.equal(rows[2].partial, true);
    assert.deepEqual(trendEngines([W46, W47]), ['chatgpt-ui', 'google-aio', 'anthropic', 'perplexity']);
    assert.equal(weekRange(W47), 'Nov 16 – Nov 22');
  });

  test('a report has the fields the view reads', () => {
    assert.equal(isGeoReport({ weeks: [W47], updated_at: '2026-11-23T06:20:00Z' }), true);
    assert.equal(isGeoReport({ weeks: [], updated_at: null }), true);
    assert.equal(isGeoReport({ weeks: [{ week: 'x' }], updated_at: null }), false);
    assert.equal(isGeoReport(null), false);
  });
});

describe('what the section renders', () => {
  test('two weeks and a running one: tiles, engines, won questions, Google, pages, needs a person', () => {
    const html = renderToStaticMarkup(<GeoReportView r={{ weeks: [W46, W47, W48_RUNNING], updated_at: '2026-11-23T06:20:00Z' }} />);
    assert.match(html, /2026-W47 · Nov 16 – Nov 22 against 2026-W46/);
    assert.match(html, /4 \/ 26<span[^>]*>\+3<\/span>/);
    assert.match(html, /this week so far/);
    assert.match(html, /ChatGPT \(chatgpt\.com\)/);
    assert.match(html, /Persistent volumes mounted into many sandboxes\?/);
    assert.match(html, /cloud hypervisor vs firecracker \(6\)/);
    assert.match(html, /e2b-alternative<\/td><td[^>]*>URL is unknown to Google/);
    assert.match(html, /href="https:\/\/github\.com\/kortix-ai\/platinum\/pull\/3651"/);
    assert.match(html, /fresh, not yet final/);
    // "needs a person" is the newest push's list: the running week's supersedes the finished week's.
    assert.match(html, /Perplexity: 33 answers failed this week/);
    assert.doesNotMatch(html, /Google AI Overview: 91 answers failed/);
    assert.match(renderToStaticMarkup(<GeoReportView r={{ weeks: [W46, W47], updated_at: null }} />), /Google AI Overview: 91 answers failed this week/);
  });

  test('no weeks yet says when the agent pushes; loading says so before the first answer', () => {
    assert.match(renderToStaticMarkup(<GeoReportView r={{ weeks: [], updated_at: null }} />), /pushes the finished week every Monday and the week in progress daily/);
    const loading = renderToStaticMarkup(<GeoView token="" apiJSON={() => new Promise(() => {})} />);
    assert.match(loading, /aria-label="loading GEO"/);
  });

  test('mounted as its own GEO section in the admin panel', () => {
    const app = readFileSync(resolve(here, '../app/admin/admin-app.tsx'), 'utf8');
    assert.match(app, /\{ id: 'geo',\s+label: 'GEO',\s+icon: Radar \}/);
    assert.match(app, /case 'geo':\s+return html`<\$\{Card\} title="GEO[^"]*"><\$\{GeoView\} token=\$\{token\} apiJSON=\$\{apiJSON\} charts=\$\{geoCharts\}/);
  });
});
