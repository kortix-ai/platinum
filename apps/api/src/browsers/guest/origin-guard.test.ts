// The guard of a live link limited to origins (origin-guard.cjs): its rules, as the control plane
// writes them and the guest reads them, and what it decides on a connection's commands. Its pause
// of real navigations runs in live.origins.e2e.test.ts against a real Chromium.

import { expect, test } from 'bun:test';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const g = require('./origin-guard.cjs') as {
  parseRule(s: unknown): { scheme: string; host: string; port: string; sub: boolean; text: string } | null;
  parseRules(l: unknown): unknown[] | null;
  allows(r: unknown[], url: string): boolean;
  shows(r: unknown[], url: unknown): boolean;
  opens(r: unknown[], url: unknown): boolean;
  rulesOf(path: string): unknown[] | null | undefined;
  createGuard(o: { browserPath: () => Promise<string | null>; port: number }): {
    command(text: string, guarded: { rules: unknown[] } | undefined, sessions: Map<string, { target: string }> | undefined, reply: (o: any) => void,
      answer?: (id: number, sessionId: string | undefined, f: (r: any) => void) => void): boolean;
    active(): boolean;
  };
  MAX_RULES: number;
  PARAM: string;
};

test('a rule is a canonical origin or *.site, nothing else', () => {
  expect(g.parseRule('https://www.linkedin.com')).toMatchObject({ scheme: 'https:', host: 'www.linkedin.com', port: '', sub: false });
  expect(g.parseRule('https://*.linkedin.com')).toMatchObject({ host: 'linkedin.com', sub: true });
  expect(g.parseRule('http://example.com:8080')).toMatchObject({ scheme: 'http:', port: '8080' });
  expect(g.parseRule('https://[2001:db8::1]')).toMatchObject({ host: '[2001:db8::1]' });
  for (const bad of ['https://www.linkedin.com/', 'https://WWW.linkedin.com', 'https://x.com:443', 'https://x.com/login', 'https://x.com?a=1',
    'https://x.com#f', 'https://u:p@x.com', 'ftp://x.com', 'data:text/html,x', 'javascript:alert(1)', 'https://*.', 'https://*', 'https://a.*.com',
    'https://*.1.2.3.4', 'https://x.com.', 'https://xn--bcher-kva.example/', 'https://bücher.example', ' https://x.com', '', 7, null]) {
    expect([bad, g.parseRule(bad)]).toEqual([bad, null]);
  }
  expect(g.parseRules([])).toBeNull();
  expect(g.parseRules(Array.from({ length: g.MAX_RULES + 1 }, (_, i) => `https://s${i}.example`))).toBeNull();
  expect(g.parseRules(['https://a.example', 'nope'])).toBeNull();
  expect(g.parseRules('https://a.example')).toBeNull();
});

test('a URL is allowed by scheme, host and port; *.site takes the site and every host under it', () => {
  const exact = g.parseRules(['https://www.linkedin.com'])!, site = g.parseRules(['https://*.linkedin.com'])!;
  expect(g.allows(exact, 'https://www.linkedin.com/login?x=1#y')).toBe(true);
  expect(g.allows(exact, 'https://WWW.LinkedIn.com/')).toBe(true);
  for (const no of ['http://www.linkedin.com/', 'https://www.linkedin.com:8443/', 'https://linkedin.com/', 'https://m.www.linkedin.com/',
    'https://www.linkedin.com.evil.example/', 'https://evilwww.linkedin.com/', 'https://www.linkedin.com./', 'data:text/html,x', 'blob:https://www.linkedin.com/1',
    'about:blank', 'javascript:1', 'file:///etc/passwd', 'chrome://version', 'not a url']) {
    expect([no, g.allows(exact, no)]).toEqual([no, false]);
  }
  for (const yes of ['https://linkedin.com/', 'https://www.linkedin.com/', 'https://a.b.linkedin.com/x']) expect(g.allows(site, yes)).toBe(true);
  for (const no of ['https://evillinkedin.com/', 'https://linkedin.com.evil.example/', 'http://www.linkedin.com/']) expect(g.allows(site, no)).toBe(false);
  // Shown: blank, an allowed origin, a blob of one. Opened: blank or an allowed origin only.
  expect(['', 'about:blank', 'https://www.linkedin.com/x', 'blob:https://www.linkedin.com/u'].map((u) => g.shows(exact, u))).toEqual([true, true, true, true]);
  expect(['data:text/html,x', 'blob:https://evil.example/u', 'chrome://newtab/', 'https://evil.example/'].map((u) => g.shows(exact, u))).toEqual([false, false, false, false]);
  expect([undefined, '', 'about:blank', 'https://www.linkedin.com/'].map((u) => g.opens(exact, u))).toEqual([true, true, true, true]);
  expect(['about:srcdoc', 'blob:https://www.linkedin.com/u', 'data:,', 7].map((u) => g.opens(exact, u))).toEqual([false, false, false, false]);
});

test('the upgrade path names the rules once, or none', () => {
  const q = (v: string) => `/devtools/browser?${g.PARAM}=${encodeURIComponent(v)}`;
  expect(g.rulesOf('/')).toBeUndefined();
  expect(g.rulesOf('/devtools/browser/abc?x=1')).toBeUndefined();
  expect(g.rulesOf(q('https://a.example,https://*.b.example'))).toHaveLength(2);
  expect(g.rulesOf(q(''))).toBeNull();
  expect(g.rulesOf(q('https://a.example,'))).toBeNull();
  expect(g.rulesOf(`${q('https://a.example')}&${g.PARAM}=${encodeURIComponent('https://b.example')}`)).toBeNull();
});

test('a guarded connection\'s own navigation off its rules is answered, never sent; others leave tickets', () => {
  const guard = g.createGuard({ browserPath: async () => null, port: 1 });
  const rules = g.parseRules(['https://www.linkedin.com'])!;
  const replies: any[] = [];
  const say = (m: object) => JSON.stringify(m);
  const on = (text: string, guarded = true) => guard.command(text, guarded ? { rules } : undefined, new Map([['S', { target: 'T' }]]), (o) => replies.push(o));
  expect(on(say({ id: 1, method: 'Page.navigate', params: { url: 'https://evil.example/' }, sessionId: 'S' }))).toBe(true);
  expect(replies.at(-1)).toMatchObject({ id: 1, sessionId: 'S', error: { code: -32602 } });
  expect(replies.at(-1).error.message).toContain('allowed origins (https://www.linkedin.com)');
  expect(on(say({ id: 2, method: 'Target.createTarget', params: { url: 'data:text/html,x' } }))).toBe(true);
  // A JSON escape spells the same method: judged on the parsed message.
  expect(on('{"id":3,"method":"Page.navig\\u0061te","params":{"url":"https://evil.example/"},"sessionId":"S"}')).toBe(true);
  expect(on(say({ id: 4, method: 'Page.navigate', params: { url: 'https://www.linkedin.com/login' }, sessionId: 'S' }))).toBe(false);
  expect(on(say({ id: 5, method: 'Target.createTarget', params: { url: 'about:blank' } }))).toBe(false);
  expect(on(say({ id: 6, method: 'Input.insertText', params: { text: 'x' }, sessionId: 'S' }))).toBe(false);
  expect(replies).toHaveLength(3);
  // Another connection (the agent's) is never answered here.
  expect(on(say({ id: 7, method: 'Page.navigate', params: { url: 'https://evil.example/' }, sessionId: 'S' }), false)).toBe(false);
  expect(on(say({ id: 8, method: 'Target.createTarget', params: { url: 'https://evil.example/' } }), false)).toBe(false);
  expect(replies).toHaveLength(3);
  expect(guard.active()).toBe(false);
});

test('an agent\'s new tab with a URL asks for the answer that names the tab; nothing else does', () => {
  const guard = g.createGuard({ browserPath: async () => null, port: 1 });
  const rules = g.parseRules(['https://www.linkedin.com'])!;
  const asked: [number, string | undefined][] = [];
  const on = (m: object, guarded = false) => guard.command(JSON.stringify(m), guarded ? { rules } : undefined, new Map([['S', { target: 'T' }]]), () => {},
    (id, sessionId, f) => { asked.push([id, sessionId]); f({ targetId: 'NEW' }); });
  expect(on({ id: 1, method: 'Target.createTarget', params: { url: 'https://evil.example/' } })).toBe(false);
  expect(on({ id: 2, method: 'Target.createTarget', params: { url: 'https://evil.example/' }, sessionId: 'S' })).toBe(false);
  expect(asked).toEqual([[1, undefined], [2, 'S']]);
  // A blank new tab, a navigate, a reload and a guarded connection's own new tab leave no such question.
  on({ id: 3, method: 'Target.createTarget', params: { url: '' } });
  on({ id: 4, method: 'Page.navigate', params: { url: 'https://evil.example/' }, sessionId: 'S' });
  on({ id: 5, method: 'Page.reload', params: {}, sessionId: 'S' });
  on({ id: 6, method: 'Target.createTarget', params: { url: 'https://www.linkedin.com/' } }, true);
  expect(asked).toHaveLength(2);
});
