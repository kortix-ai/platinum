// The restricted-CDP filter (cdp-filter.cjs) and extensions: a content script's isolated world
// (origin chrome-extension://) is never announced to a client, and a command may name only an
// execution context the connection was told of on that session (a page's world, a world it made).
// extensions.e2e.test.ts runs the same against a real Chromium with an extension loaded.

import { expect, test } from 'bun:test';

type Sessions = Map<string, { targetId?: string; type?: string; url?: string }>;
const filter = require('./cdp-filter.cjs') as {
  command(text: string, sessions: Sessions, st?: any): { forward?: string; reply?: string };
  event(text: string, sessions: Sessions, st?: any): string | null;
  newState(sessions?: Sessions): any;
};
const sessions: Sessions = new Map([['S', { targetId: 'T', type: 'page', url: 'https://a.example/' }]]);
const created = (id: number, origin: string, uniqueId: string, name = '') =>
  JSON.stringify({ method: 'Runtime.executionContextCreated', sessionId: 'S', params: { context: { id, origin, name, uniqueId, auxData: { frameId: 'T' } } } });
/** The client turns Runtime and Page on for session S (a context id is taken only then). */
const enable = (st: any, sessionId = 'S') => {
  for (const method of ['Page.enable', 'Runtime.enable']) expect(filter.command(JSON.stringify({ id: 99, method, sessionId }), sessions, st).forward).toBeDefined();
  return st;
};
const refused = (st: any, m: object) => {
  const v = filter.command(JSON.stringify({ id: 1, sessionId: 'S', ...m }), sessions, st);
  return v.reply ? JSON.parse(v.reply).error.message as string : null;
};

test('an extension\'s world is never announced; a page\'s is, and only it may be named', () => {
  const st = enable(filter.newState(sessions));
  expect(filter.event(created(1, 'https://a.example', 'u-page'), sessions, st)).not.toBeNull();
  expect(filter.event(created(2, 'chrome-extension://abcdefghijklmnopabcdefghijklmnop', 'u-ext', 'My Wallet'), sessions, st)).toBeNull();
  expect(filter.event(JSON.stringify({ method: 'Runtime.executionContextDestroyed', sessionId: 'S', params: { executionContextId: 2 } }), sessions, st)).toBeNull();
  expect(filter.event(created(3, 'https://a.example', 'u-page3'), sessions, st)).not.toBeNull();
  expect(filter.event(JSON.stringify({ method: 'Runtime.executionContextDestroyed', sessionId: 'S', params: { executionContextId: 3 } }), sessions, st)).not.toBeNull();

  expect(refused(st, { method: 'Runtime.evaluate', params: { expression: '1', contextId: 1 } })).toBeNull();
  expect(refused(st, { method: 'Runtime.evaluate', params: { expression: '1', uniqueContextId: 'u-page' } })).toBeNull();
  expect(refused(st, { method: 'Runtime.evaluate', params: { expression: '1' } })).toBeNull();
  for (const m of [
    { method: 'Runtime.evaluate', params: { expression: 'chrome.runtime.id', contextId: 2 } },
    { method: 'Runtime.evaluate', params: { expression: '1', contextId: 3 } },
    { method: 'Runtime.evaluate', params: { expression: '1', uniqueContextId: 'u-ext' } },
    { method: 'Runtime.callFunctionOn', params: { functionDeclaration: '() => 1', executionContextId: 2 } },
    { method: 'Runtime.callFunctionOn', params: { functionDeclaration: '() => 1', uniqueContextId: 'u-ext' } },
    { method: 'Runtime.compileScript', params: { expression: '1', sourceURL: '', persistScript: true, executionContextId: 2 } },
    { method: 'Runtime.runScript', params: { scriptId: '1', executionContextId: 2 } },
    { method: 'Runtime.globalLexicalScopeNames', params: { executionContextId: 2 } },
    { method: 'Runtime.addBinding', params: { name: 'b', executionContextId: 2 } },
    { method: 'Runtime.addBinding', params: { name: 'b', executionContextName: 'My Wallet' } },
    { method: 'DOM.resolveNode', params: { nodeId: 1, executionContextId: 2 } },
  ]) expect(refused(st, m)).toContain('names an execution context this connection was not told of');
  // A context of another session is not this one's.
  expect(refused(st, { method: 'Runtime.evaluate', params: { expression: '1', contextId: 1 }, sessionId: 'S2' })).not.toBeNull();
});

test('a world the client makes (Page.createIsolatedWorld) is one it may name, by the answer alone', () => {
  const st = enable(filter.newState(sessions));
  const ask = filter.command(JSON.stringify({ id: 7, sessionId: 'S', method: 'Page.createIsolatedWorld', params: { frameId: 'T', worldName: 'mine' } }), sessions, st);
  expect(ask.forward).toBeDefined();
  expect(filter.event(JSON.stringify({ id: 7, sessionId: 'S', result: { executionContextId: 9 } }), sessions, st)).not.toBeNull();
  expect(refused(st, { method: 'Runtime.evaluate', params: { expression: '1', contextId: 9 } })).toBeNull();
  // An answer to something else names nothing.
  expect(filter.event(JSON.stringify({ id: 8, sessionId: 'S', result: { executionContextId: 10 } }), sessions, st)).not.toBeNull();
  expect(refused(st, { method: 'Runtime.evaluate', params: { expression: '1', contextId: 10 } })).not.toBeNull();
});

// ── the second review of #4055: what a content script's world makes, and remote object ids ─────

const ev = (st: any, m: object) => filter.event(JSON.stringify({ sessionId: 'S', ...m }), sessions, st);
/** A state told of the page's main world (2) and an extension's world (4, never announced). */
const told = () => {
  const st = enable(filter.newState(sessions));
  filter.event(created(2, 'https://a.example', 'u-page'), sessions, st);
  filter.event(created(4, 'chrome-extension://abcdefghijklmnopabcdefghijklmnop', 'u-ext', 'My Wallet'), sessions, st);
  return st;
};
const ISO = '-7663225581569690461';
const obj = (ctx: number, n = 1, iso = ISO) => ({ type: 'object', className: 'Object', objectId: `${iso}.${ctx}.${n}` });

test('M2: console calls, uncaught errors, inspect and binding calls of a world the client was not told of are dropped', () => {
  const st = told();
  for (const [ctx, kept] of [[2, true], [4, false], [9, false]] as const) {
    const events = [
      { method: 'Runtime.consoleAPICalled', params: { type: 'log', args: [{ type: 'string', value: 'cs-log' }, obj(ctx)], executionContextId: ctx, timestamp: 1 } },
      { method: 'Runtime.exceptionThrown', params: { timestamp: 1, exceptionDetails: { exceptionId: 1, text: 'Uncaught', lineNumber: 0, columnNumber: 0, executionContextId: ctx, exception: obj(ctx, 2) } } },
      { method: 'Runtime.inspectRequested', params: { object: obj(ctx, 3), hints: {}, executionContextId: ctx } },
      { method: 'Runtime.inspectRequested', params: { object: obj(ctx, 3), hints: {} } },
      { method: 'Runtime.bindingCalled', params: { name: 'b', payload: 'x', executionContextId: ctx } },
    ];
    for (const e of events) expect(ev(st, e) !== null).toBe(kept);
  }
  // Named as the page's world but carrying an object of another: dropped.
  expect(ev(st, { method: 'Runtime.consoleAPICalled', params: { type: 'log', args: [obj(4)], executionContextId: 2, timestamp: 1 } })).toBeNull();
  expect(ev(st, { method: 'Runtime.consoleAPICalled', params: { type: 'log', args: [{ type: 'object', objectId: '{"injectedScriptId":4,"id":1}' }], executionContextId: 2, timestamp: 1 } })).toBeNull();
  // No context named at all: dropped.
  expect(ev(st, { method: 'Runtime.exceptionThrown', params: { timestamp: 1, exceptionDetails: { exceptionId: 1, text: 'x', lineNumber: 0, columnNumber: 0 } } })).toBeNull();
  // Log entries and WebMCP answers keep their news, without an object of an unknown world.
  const log = JSON.parse(ev(st, { method: 'Log.entryAdded', params: { entry: { source: 'violation', level: 'verbose', text: 't', timestamp: 1, args: [obj(4), obj(2)] } } })!);
  expect(log.params.entry.args).toEqual([obj(2)]);
  const plain = { method: 'Log.entryAdded', params: { entry: { source: 'network', level: 'error', text: 't', timestamp: 1 } } };
  expect(ev(st, plain)).toBe(JSON.stringify({ sessionId: 'S', ...plain }));
  expect(JSON.parse(ev(st, { method: 'WebMCP.toolResponded', params: { invocationId: 'i', status: 'Error', exception: obj(4) } })!).params.exception).toBeUndefined();
});

test('M2: a remote object id is taken only of an isolate and context the client was handed an object of', () => {
  const st = told();
  const call = (method: string, params: object, sessionId = 'S', id = 1) => filter.command(JSON.stringify({ id, method, params, sessionId }), sessions, st);
  const no = (method: string, params: object, sessionId?: string) => {
    const r = call(method, params, sessionId);
    return r.reply ? JSON.parse(r.reply).error.message as string : null;
  };
  const READ = 'function () { return chrome.storage; }';
  // Nothing handed yet: the review's three vectors and every parameter that names one are refused.
  const refusedAll = (id: string) => [
    ['Runtime.callFunctionOn', { objectId: id, functionDeclaration: READ }],
    ['Runtime.callFunctionOn', { executionContextId: 2, functionDeclaration: READ, arguments: [{ value: 1 }, { objectId: id }] }],
    ['Runtime.getProperties', { objectId: id }], ['Runtime.releaseObject', { objectId: id }],
    ['Runtime.awaitPromise', { promiseObjectId: id }], ['Runtime.queryObjects', { prototypeObjectId: id }],
    ['Runtime.getExceptionDetails', { errorObjectId: id }], ['DOM.describeNode', { objectId: id }], ['DOM.requestNode', { objectId: id }],
    ['DOMDebugger.getEventListeners', { objectId: id }], ['Accessibility.queryAXTree', { objectId: id }], ['Overlay.highlightNode', { highlightConfig: {}, objectId: id }],
  ] as const;
  for (const [method, params] of refusedAll(obj(2).objectId)) expect(no(method, params)).toContain('names a remote object of an execution context');
  // Handed one by the answer to its own evaluate (no context named: the page's main world).
  expect(call('Runtime.evaluate', { expression: 'document' }, 'S', 11).forward).toBeDefined();
  expect(ev(st, { id: 11, result: { result: obj(2, 7) } })).not.toBeNull();
  for (const [method, params] of refusedAll(obj(2, 99).objectId)) expect(no(method, params)).toBeNull();
  // The extension's world, the review's forged `<isolate>.<n>.1`, another isolate's, another session's, or not V8's form: refused.
  for (const id of [obj(4).objectId, obj(3).objectId, `${ISO}.4.7`, obj(2, 1, '123').objectId, '{"injectedScriptId":2,"id":1}', '2.1', `${ISO}.2.1.0`, `${ISO}.2.x`, ''])
    expect(no('Runtime.callFunctionOn', { objectId: id, functionDeclaration: READ })).toContain('names a remote object');
  expect(no('Runtime.callFunctionOn', { objectId: 7, functionDeclaration: READ })).toContain('names a remote object');
  expect(no('Runtime.callFunctionOn', { objectId: obj(2).objectId, functionDeclaration: READ }, 'S2')).not.toBeNull();
  // An answer to a command that hands no object, or to one never asked, hands none.
  expect(ev(st, { id: 12, result: { result: obj(5) } })).not.toBeNull();
  expect(no('Runtime.getProperties', { objectId: obj(5).objectId })).toContain('names a remote object');
  // Handed one by a console call it was passed (the page's world): it may use it.
  const t = filter.newState(sessions);
  filter.event(created(2, 'https://a.example', 'u-page'), sessions, t);
  expect(filter.event(JSON.stringify({ sessionId: 'S', method: 'Runtime.consoleAPICalled', params: { type: 'log', args: [obj(2, 5)], executionContextId: 2, timestamp: 1 } }), sessions, t)).not.toBeNull();
  expect(filter.command(JSON.stringify({ id: 1, sessionId: 'S', method: 'Runtime.getProperties', params: { objectId: obj(2, 5).objectId } }), sessions, t).forward).toBeDefined();
});

test('M2: a context the client was told of is forgotten when it is destroyed, the contexts are cleared, Runtime is disabled or the session ends', () => {
  const named = (st: any, ctx: number) => !filter.command(JSON.stringify({ id: 1, sessionId: 'S', method: 'Runtime.evaluate', params: { expression: '1', contextId: ctx } }), sessions, st).reply;
  let st = told();
  expect(named(st, 2)).toBe(true);
  // A cross-site navigation: Chromium clears the contexts, and the next renderer numbers them from 1 again.
  expect(ev(st, { method: 'Runtime.executionContextsCleared', params: {} })).not.toBeNull();
  expect(named(st, 2)).toBe(false);
  // The next site's main world (1) is told; the extension's world there (2) is not.
  filter.event(created(1, 'https://b.example', 'u-b'), sessions, st);
  filter.event(created(2, 'chrome-extension://abcdefghijklmnopabcdefghijklmnop', 'u-ext2', 'My Wallet'), sessions, st);
  expect([named(st, 1), named(st, 2)]).toEqual([true, false]);
  // Destroyed: that one only.
  st = told();
  filter.event(created(3, 'https://a.example', 'u-3', 'mine'), sessions, st);
  expect(ev(st, { method: 'Runtime.executionContextDestroyed', params: { executionContextId: 3 } })).not.toBeNull();
  expect([named(st, 2), named(st, 3)]).toEqual([true, false]);
  // Runtime.disable or Page.disable (no clear need come after either) and the session's end.
  for (const method of ['Runtime.disable', 'Page.disable']) {
    st = told();
    expect(filter.command(JSON.stringify({ id: 5, sessionId: 'S', method }), sessions, st).forward).toBeDefined();
    expect(named(st, 2)).toBe(false);
  }
  st = told();
  const own = new Map(sessions);
  filter.event(JSON.stringify({ method: 'Target.detachedFromTarget', params: { sessionId: 'S' } }), own, st);
  expect(named(st, 2)).toBe(false);
});

test('M2: a context id is taken only while the session\'s document changes reach the filter: Runtime on, and Page on a page', () => {
  const named = (st: any, ctx: number, sessionId = 'S', s = sessions) =>
    !filter.command(JSON.stringify({ id: 1, sessionId, method: 'Runtime.evaluate', params: { expression: '1', contextId: ctx } }), s, st).reply;
  // A world made without Runtime or Page on (the review's stale-id chain: no clear would come).
  for (const on of [[], ['Runtime.enable'], ['Page.enable']]) {
    const st = filter.newState(sessions);
    for (const method of on) filter.command(JSON.stringify({ id: 98, method, sessionId: 'S' }), sessions, st);
    filter.command(JSON.stringify({ id: 7, sessionId: 'S', method: 'Page.createIsolatedWorld', params: { frameId: 'T', worldName: 'w' } }), sessions, st);
    filter.event(JSON.stringify({ id: 7, sessionId: 'S', result: { executionContextId: 5 } }), sessions, st);
    expect(named(st, 5)).toBe(false);
    // Both on: it may.
    enable(st);
    expect(named(st, 5)).toBe(true);
  }
  // A worker keeps its one document: Runtime alone.
  const workers = new Map([['W', { targetId: 'TW', type: 'service_worker', url: 'https://a.example/sw.js' }]]);
  const st = filter.newState(workers);
  filter.command(JSON.stringify({ id: 1, method: 'Runtime.enable', sessionId: 'W' }), workers, st);
  filter.event(JSON.stringify({ sessionId: 'W', method: 'Runtime.executionContextCreated', params: { context: { id: 1, origin: 'https://a.example', name: '', uniqueId: 'u-w' } } }), workers, st);
  expect(named(st, 1, 'W', workers)).toBe(true);
  // A uniqueContextId is unique across renderers: it needs neither.
  const u = filter.newState(sessions);
  filter.event(created(2, 'https://a.example', 'u-page'), sessions, u);
  expect(filter.command(JSON.stringify({ id: 1, sessionId: 'S', method: 'Runtime.evaluate', params: { expression: '1', uniqueContextId: 'u-page' } }), sessions, u).forward).toBeDefined();
});

// ── the third review of #4055: the handed-object set over a long connection ─────────────────────

test('R3: handed objects of an ended context are forgotten; 20,000 objects across contexts never push out a live handle', () => {
  const two: Sessions = new Map([['S1', { targetId: 'T1', type: 'page', url: 'https://a.example/' }], ['S2', { targetId: 'T2', type: 'page', url: 'https://a.example/' }]]);
  const st = filter.newState(two);
  let id = 0;
  const on = (sid: string, m: object) => filter.event(JSON.stringify({ sessionId: sid, ...m }), two, st);
  /** The answer to the client's own evaluate hands it `objectId`. */
  const hand = (sid: string, objectId: string) => {
    const i = ++id;
    filter.command(JSON.stringify({ id: i, sessionId: sid, method: 'Runtime.evaluate', params: { expression: 'x' } }), two, st);
    on(sid, { id: i, result: { result: { type: 'object', objectId } } });
  };
  const use = (sid: string, objectId: string) => !filter.command(JSON.stringify({ id: ++id, sessionId: sid, method: 'Runtime.callFunctionOn', params: { objectId, functionDeclaration: 'function () {}' } }), two, st).reply;
  const created = (sid: string, ctx: number) => on(sid, { method: 'Runtime.executionContextCreated', params: { context: { id: ctx, origin: 'https://a.example', name: '' } } });

  hand('S1', '-111.1.1');
  expect(use('S1', '-111.1.1')).toBe(true);
  // Tab 2: 20,000 objects, in 2,000 contexts of 200 renderers, each context destroyed and each
  // renderer cleared as Chromium reports them. Tab 1's handle is never used meanwhile.
  for (let r = 0; r < 200; r++) {
    for (let c = 1; c <= 10; c++) {
      created('S2', c);
      for (let n = 1; n <= 10; n++) hand('S2', `${5000 + r}.${c}.${n}`);
      if (c % 2) on('S2', { method: 'Runtime.executionContextDestroyed', params: { executionContextId: c } });
    }
    on('S2', { method: 'Runtime.executionContextsCleared', params: {} });
  }
  expect(st.objects.size).toBe(1);
  expect(use('S1', '-111.1.1')).toBe(true);
  // A destroyed context's objects go, its sibling's stay; a cleared session's all go.
  created('S2', 1); created('S2', 2);
  hand('S2', '9.1.1'); hand('S2', '9.2.1');
  on('S2', { method: 'Runtime.executionContextDestroyed', params: { executionContextId: 1 } });
  expect([use('S2', '9.1.1'), use('S2', '9.2.1')]).toEqual([false, true]);
  on('S2', { method: 'Runtime.executionContextsCleared', params: {} });
  expect(use('S2', '9.2.1')).toBe(false);
  // A session's end forgets its objects.
  filter.event(JSON.stringify({ method: 'Target.detachedFromTarget', params: { sessionId: 'S1' } }), new Map(two), st);
  expect(use('S1', '-111.1.1')).toBe(false);
});

test('R3: with no clears at all (Runtime off), a handle in use stays while 20,000 others come and go; the set stays bounded', () => {
  const two: Sessions = new Map([['S1', { targetId: 'T1', type: 'page', url: 'https://a.example/' }], ['S2', { targetId: 'T2', type: 'page', url: 'https://a.example/' }]]);
  const st = filter.newState(two);
  let id = 0;
  const hand = (sid: string, objectId: string) => {
    const i = ++id;
    filter.command(JSON.stringify({ id: i, sessionId: sid, method: 'Runtime.evaluate', params: { expression: 'x' } }), two, st);
    filter.event(JSON.stringify({ id: i, sessionId: sid, result: { result: { type: 'object', objectId } } }), two, st);
  };
  const use = (sid: string, objectId: string) => !filter.command(JSON.stringify({ id: ++id, sessionId: sid, method: 'Runtime.callFunctionOn', params: { objectId, functionDeclaration: 'function () {}' } }), two, st).reply;
  hand('S1', '-111.1.1');
  hand('S1', '-222.1.1');
  for (let n = 0; n < 20_000; n++) {
    hand('S2', `${2000 + n}.1.1`);
    if (n % 4000 === 0) expect(use('S1', '-111.1.1')).toBe(true);
  }
  expect(st.objects.size).toBeLessThanOrEqual(16384);
  // Used every 4,000 objects: kept. Never used: the oldest, pushed out.
  expect([use('S1', '-111.1.1'), use('S1', '-222.1.1')]).toEqual([true, false]);
});
