import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import React from 'react';
import htm from 'htm';
import { renderToStaticMarkup } from 'react-dom/server';

const source = readFileSync(new URL('../app/admin/admin-app.tsx', import.meta.url), 'utf8');
const component = source.slice(source.indexOf('const CacheNodeUpdate ='), source.indexOf('const CacheNodeActions ='));
function rig({ confirm = true, httpStatus = 202, response = { correlation: 'test', runs_url: 'https://github.com/kortix-ai/platinum/actions' } } = {}) {
  const state = [];
  let cursor = 0;
  const requests = [], confirmations = [], polls = [];
  const progress = { data: null, err: null };
  const View = new Function('useState', 'useFetch', 'apiFetch', 'uiConfirm', 'html', component + '; return CacheNodeUpdate;')(
    (initial) => { const i = cursor++; if (!(i in state)) state[i] = initial; return [state[i], value => { state[i] = value; }]; },
    (path) => { polls.push(path); return progress; },
    async (path, token, opts) => { requests.push({ path, token, opts }); return Response.json(response, { status: httpStatus }); },
    async (props) => { confirmations.push(props); return confirm; }, htm.bind(React.createElement),
  );
  const render = (nodeState = 'ready', behind = true) => { cursor = 0; return View({ node: { id: 'node-1', label: 'Cache 1', state: nodeState }, token: 'test-token', behind }); };
  return { render, requests, confirmations, polls, progress };
}
const button = view => React.Children.toArray(view.props.children).find(child => child.type === 'button');

describe('cache update controls', () => {
  test('renders a labeled button and disables ineligible nodes', () => {
    const r = rig();
    expect(button(r.render()).props.disabled).toBe(false);
    expect(renderToStaticMarkup(r.render())).toContain('Update');
    // #1499 gates the Update button on being behind; a current node is not flagged.
    expect(renderToStaticMarkup(r.render('ready', false))).not.toContain('Update');
    expect(button(r.render('disabled')).props.disabled).toBe(true);
    expect(button(r.render('draining')).props.disabled).toBe(true);
  });
  test('cancelling the restart explanation makes no request', async () => {
    const r = rig({ confirm: false }); await button(r.render()).props.onClick();
    expect(r.requests).toHaveLength(0);
    expect(r.confirmations[0].body).toContain('fall back to S3');
  });
  test('dispatch is tracked, not displayed as a successful deployment', async () => {
    const r = rig(); await button(r.render()).props.onClick(); const view = r.render();
    expect(r.requests[0].path).toBe('/v1/admin/cache-nodes/node-1/roll');
    expect(r.requests[0].opts.method).toBe('POST');
    expect(button(view).props.disabled).toBe(true);
    expect(renderToStaticMarkup(view)).toContain('View deployment');
    expect(renderToStaticMarkup(view)).not.toContain('Deployment succeeded');
    expect(r.polls.at(-1)).toContain('/rolls/test');
  });
  test('failed run stays visibly failed and permits an explicit retry', async () => {
    const r = rig(); await button(r.render()).props.onClick();
    r.progress.data = { state: 'completed', conclusion: 'failure' };
    const view = r.render(); expect(renderToStaticMarkup(view)).toContain('Deployment failure');
    expect(button(view).props.disabled).toBe(false);
  });
  test('unknown dispatch outcome keeps tracking rather than offering a duplicate immediately', async () => {
    const r = rig({ httpStatus: 502, response: { correlation: 'test', runs_url: 'https://github.com', error: 'Dispatch outcome is unknown' } });
    await button(r.render()).props.onClick();
    const view = r.render(); expect(button(view).props.disabled).toBe(true);
    expect(renderToStaticMarkup(view)).toContain('Dispatch outcome is unknown');
  });
});
