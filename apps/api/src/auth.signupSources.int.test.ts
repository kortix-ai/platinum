import { afterAll, expect } from 'bun:test';
import { DB_READY, dbTest, intPg } from './test/integration';
import { __setConfigValueForTest } from './config';
import { lateServer } from './test/lateServer';
import { cleanupOrg } from './test/factories';
const pg = intPg(2);
const email = `pdev-source-${crypto.randomUUID()}@example.com`;
let userId = '';
let server: ReturnType<typeof Bun.serve> | undefined;
afterAll(async () => {
 server?.stop(true);
 if (userId) {
  const memberships = await pg`SELECT organization_id FROM bauth_member WHERE user_id=${userId}`;
  for(const m of memberships) await cleanupOrg(pg,m.organization_id);
  await pg`DELETE FROM bauth_session WHERE user_id=${userId}`;
  await pg`DELETE FROM bauth_account WHERE user_id=${userId}`;
  await pg`DELETE FROM bauth_user WHERE id=${userId}`;
 }
 __setConfigValueForTest('flags.signup_sources', undefined);
 await pg.end();
});
dbTest('real signup hook captures bounded context on account creation', async () => {
 const late=lateServer();const base=`http://127.0.0.1:${late.port}`;
 process.env.GITHUB_CLIENT_ID='test-client';process.env.GITHUB_CLIENT_SECRET='test-secret';
 process.env.PT_AUTH_BASE_URL=base;process.env.PT_PUBLIC_API_URL=base;process.env.PT_AUTH_TRUSTED_ORIGINS=base;
 process.env.PT_BAUTH_SECRET='signup-source-test-'.padEnd(64,'x');process.env.PT_SIGNUP_MODE='open';
 __setConfigValueForTest('flags.signup_sources',true);
 const {auth}=await import('./auth/index');server=late.serve(req=>auth.handler(req));
 const res=await fetch(base+'/api/auth/sign-up/email',{method:'POST',headers:{origin:base,'content-type':'application/json'},body:JSON.stringify({email,password:'source test password 123',name:'Source test',signup_context:{utm_source:'chatgpt',utm_medium:'answer',utm_campaign:'geo',referrer_host:'chatgpt.com'}})});
 expect(res.status).toBe(200);const b:any=await res.json();userId=b.user.id;
 const [row]=await pg`SELECT * FROM signup_sources WHERE user_id=${userId}`;
 expect(row.utm_source).toBe('chatgpt');expect(row.utm_medium).toBe('answer');expect(row.utm_campaign).toBe('geo');expect(row.referrer_host).toBe('chatgpt.com');expect(row.answered_at).toBeNull();
 // Real social initiation, persisted BetterAuth state and callback; provider
 // methods are controlled, not the auth hooks or state implementation.
 const ctx=await auth.$context;
 const provider=(ctx.socialProviders as any[]).find(p=>p.id==='github');
 provider.validateAuthorizationCode=async()=>({accessToken:'test-only',scopes:[]});
 provider.getUserInfo=async()=>({user:{id:'provider-'+email,email: 'oauth-'+email,name:'OAuth Source',emailVerified:true},data:{id:'provider-'+email}});
 async function oauth() {
  const start=await fetch(base+'/api/auth/sign-in/social',{method:'POST',headers:{origin:base,'content-type':'application/json'},body:JSON.stringify({provider:'github',callbackURL:base+'/dashboard',signup_context:{utm_source:'perplexity',utm_medium:'answer',utm_campaign:'geo-oauth',referrer_host:'perplexity.ai'}})});
  expect(start.status).toBe(200);
  const b:any=await start.json();const state=new URL(b.url).searchParams.get('state');
  const cookie=start.headers.getSetCookie().map(v=>v.split(';')[0]).join('; ');
  const callback=await fetch(base+'/api/auth/callback/github?code=test-code&state='+state,{redirect:'manual',headers:{cookie}});
  expect(callback.status).toBe(302);
 }
 await oauth();
 const [u]=await pg`SELECT id FROM bauth_user WHERE email=${'oauth-'+email}`;
 expect(!!u).toBe(true);
 const [attribution]=await pg`SELECT * FROM signup_sources WHERE user_id=${u.id}`;
 expect(attribution.utm_source).toBe('perplexity');expect(attribution.utm_medium).toBe('answer');expect(attribution.utm_campaign).toBe('geo-oauth');expect(attribution.referrer_host).toBe('perplexity.ai');
 await oauth();
 expect((await pg`SELECT * FROM signup_sources WHERE user_id=${u.id}`).length).toBe(1);
 const memberships=await pg`SELECT organization_id FROM bauth_member WHERE user_id=${u.id}`;
 for(const m of memberships) await cleanupOrg(pg,m.organization_id);
 await pg`DELETE FROM bauth_session WHERE user_id=${u.id}`;await pg`DELETE FROM bauth_account WHERE user_id=${u.id}`;await pg`DELETE FROM bauth_user WHERE id=${u.id}`;

},30000);
