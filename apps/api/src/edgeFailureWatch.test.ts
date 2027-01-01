// The CP's per-host-edge failure watch (edgeFailureWatch.ts). The incident:
// kortix-ai/platinum#3249 — two edges hung every preview for 17 min, every
// request ended `502 upstream-closed-before-headers` at the CP, and nothing
// counted them. These pin what counts, when it speaks, and that one bad app
// cannot make it speak.
import { describe, expect, test } from 'bun:test';
import { classifyEdgeResponse, makeEdgeFailureWatch, EDGE_FAILURE_SLOW_MS, type EdgeFailureReport } from './edgeFailureWatch';

const h = (o: Record<string, string> = {}) => new Headers(o);

describe('classifyEdgeResponse', () => {
  test('anything the edge answered is served: guest 5xx, edge 404 verdicts', () => {
    expect(classifyEdgeResponse(200, h({ 'x-pt-edge-served': '1' }), 5)).toBe('served');
    expect(classifyEdgeResponse(502, h({ 'x-pt-edge-served': '1' }), 5)).toBe('served');   // the guest's own 502
    expect(classifyEdgeResponse(404, h({ 'x-pt-edge-verdict': 'token-required' }), 5)).toBe('served');
    expect(classifyEdgeResponse(502, h({ 'x-pt-edge-verdict': 'upstream-error' }), 5)).toBe('served'); // the edge reached its own verdict
  });
  test('the edge database gone is a failure, even though the edge answered', () => {
    expect(classifyEdgeResponse(503, h({ 'x-pt-edge-verdict': 'route-lookup-unavailable' }), 5)).toBe('failed');
  });
  test('a 502 with no edge marker is the CP saying the edge never answered (the #3249 shape)', () => {
    expect(classifyEdgeResponse(502, h(), 32_300)).toBe('failed');
    expect(classifyEdgeResponse(502, h(), 3)).toBe('failed');     // refused / reset at once
  });
  test('a client that gave up on a silent edge counts only after SLOW_MS', () => {
    expect(classifyEdgeResponse(499, h(), EDGE_FAILURE_SLOW_MS)).toBe('failed');
    expect(classifyEdgeResponse(499, h(), 1_000)).toBe('served');
  });
});

describe('makeEdgeFailureWatch', () => {
  function rig() {
    let t = 0;
    const reports: EdgeFailureReport[] = [];
    const w = makeEdgeFailureWatch({ report: (r) => reports.push(r), now: () => t });
    return { w, reports, advance: (ms: number) => { t += ms; } };
  }

  test('a dead edge failing every sandbox on it speaks once, within the window', () => {
    const { w, reports } = rig();
    for (let i = 0; i < 30; i++) w.note('51.158.248.121', `sbx_${i % 10}`, 'failed');
    expect(reports.length).toBe(1);
    expect(reports[0]).toMatchObject({ edge: '51.158.248.121', failed: 10, served: 0, sandboxes: 10 });
  });

  test('one broken app cannot make it speak: its failures name one sandbox', () => {
    const { w, reports } = rig();
    for (let i = 0; i < 100; i++) w.note('h', 'sbx_broken', 'failed');
    expect(reports).toEqual([]);
  });

  test('a healthy edge with a few failures among many served stays quiet', () => {
    const { w, reports } = rig();
    for (let i = 0; i < 200; i++) w.note('h', `sbx_${i % 20}`, 'served');
    for (let i = 0; i < 20; i++) w.note('h', `sbx_${i}`, 'failed');
    expect(reports).toEqual([]);
  });

  test('it repeats at most once per cooldown, and again after it while the edge is still dead', () => {
    const { w, reports, advance } = rig();
    const burst = () => { for (let i = 0; i < 12; i++) w.note('h', `sbx_${i}`, 'failed'); };
    burst(); expect(reports.length).toBe(1);
    advance(61_000); burst(); expect(reports.length).toBe(1);      // new window, inside cooldown
    advance(5 * 60_000); burst(); expect(reports.length).toBe(2);
  });

  test('edges are judged apart', () => {
    const { w, reports } = rig();
    for (let i = 0; i < 12; i++) { w.note('a', `sbx_${i}`, 'failed'); w.note('b', `sbx_${i}`, 'served'); }
    expect(reports.map((r) => r.edge)).toEqual(['a']);
  });
});
