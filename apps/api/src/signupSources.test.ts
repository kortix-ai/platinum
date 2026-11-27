import { expect, test, mock } from 'bun:test';
const writes: any[] = [];
mock.module('./config', () => ({ cfgBool: () => true }));
mock.module('./db/global', () => ({ dbGlobal: { execute: async (q: any) => { writes.push(q); return [{ user_id: 'own', answered_at: null }]; } } }));
const { Answer, Context, captureSignup, readSignupSources } = await import('./signupSources');
const { signupSourcesRoute } = await import('./api/signupSources');
const { Hono } = await import('hono');
test('enum, length, and strict own-user body', () => {
 expect(Answer.safeParse({ heard_from: 'ChatGPT' }).success).toBe(true);
 expect(Answer.safeParse({ heard_from: 'invented' }).success).toBe(false);
 expect(Answer.safeParse({ heard_from: 'Other', heard_from_other: 'x'.repeat(101) }).success).toBe(false);
 expect(Answer.safeParse({ heard_from: 'ChatGPT', user_id: 'victim' }).success).toBe(false);
 expect(Answer.safeParse({ heard_from: null }).success).toBe(true);
 expect(Context.safeParse({ utm_source: 'x'.repeat(201) }).success).toBe(false);
});
test('route requires a session, not an org key', async () => {
 const app = new Hono(); app.route('/', signupSourcesRoute);
 expect((await app.request('/presentation', {method:'POST'})).status).toBe(403);
});
test('route uses authenticated user and conditional atomic answer', async () => {
 const app = new Hono(); app.use('*', async(c,n) => { c.set('auth' as never, { userId:'own', sessionId:'s' } as never); await n(); }); app.route('/', signupSourcesRoute);
 expect((await app.request('/', { method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({heard_from:'ChatGPT'}) })).status).toBe(200);
 expect((await app.request('/', { method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({heard_from:'ChatGPT',user_id:'victim'}) })).status).toBe(400);
});
test('capture and admin query execute', async () => { await captureSignup('own', { utm_source: 'chatgpt', referrer_host:'chatgpt.com' }); expect(writes.length).toBeGreaterThan(0); await readSignupSources({execute: async () => []} as any); });
