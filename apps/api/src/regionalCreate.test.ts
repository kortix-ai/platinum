import { afterEach, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';
process.env.PT_REGION = 'eu-west';
let granted = false;
mock.module('./config', () => ({ orgMayUseRegion: (_org: string, region: string) => region === 'eu-west' || granted }));
mock.module('./regions', () => ({
  normalizeToPublicRegion: (r: string) => ['eu-west','us-east'].includes(r) ? r : null,
  landingRegionFor: (r: string, cp: string) => r || cp,
  apiOriginForRegion: (r: string) => `https://${r}.example.test`,
  regionKeys: () => ['eu-west','us-east'],
}));
let forwarded = 0;
mock.module('./crossRegionProxy', () => ({
  PROXY_HEADER: 'x-pt-proxied', servedHere: (r: string) => r === 'eu-west',
  forwardCreateToRegion: async (c: any, origin: string) => { forwarded++;return Response.json({origin,body:JSON.parse(await c.req.text()),authorization:c.req.header('authorization')}); },
  forwardToRegion: async () => { throw new Error('create must not use the consumed raw request body'); },
}));
mock.module('./api/_helpers', () => ({ isCrossOrgActor: (a: any) => a.role === 'admin' }));
const { regionalCreate } = await import('./regionalCreate');
const app = new Hono<{Variables:{auth:any}}>();
let sideEffects = 0;
app.use('*',async(c,next)=>{c.set('auth',{role:'org',orgId:'org_fixture'});await next();});
app.post('/create',async c=>{const body=await c.req.json();const result=await regionalCreate(c,body.region,true);if(result)return result;sideEffects++;return c.json({local:true});});
afterEach(()=>{granted=false;forwarded=0;sideEffects=0;});
const request = (body: any, headers: Record<string,string> = {}) => app.request('/create',{method:'POST',headers:{authorization:'Bearer fixture','content-type':'application/json',...headers},body:JSON.stringify(body)});

test('EU default image build stays local with no forwarding',async()=>{
  expect((await request({image:{base_image:'alpine:3.22'}})).status).toBe(200);
  expect(sideEffects).toBe(1);expect(forwarded).toBe(0);
});
test('ungranted US build is rejected before any build side effect',async()=>{
  const r=await request({region:'us-east',image:{base_image:'alpine:3.22'}});
  expect(r.status).toBe(403);expect((await r.json() as any).code).toBe('region_not_enabled');
  expect(sideEffects).toBe(0);expect(forwarded).toBe(0);
});
test('granted US create uses the same entry point and forwards the caller\'s body exactly once',async()=>{
  granted=true;const body={region:'us-east',image:{base_image:'alpine:3.22'},name:'fixture'};
  const r=await request(body);expect(r.status).toBe(200);
  expect(await r.json()).toEqual({origin:'https://us-east.example.test',body,authorization:'Bearer fixture'});
  expect(forwarded).toBe(1);expect(sideEffects).toBe(0);
});
test('unknown regions and second-hop misrouting cannot create or bounce',async()=>{
  granted=true;expect((await request({region:'unknown'})).status).toBe(400);
  expect((await request({region:'us-east'},{'x-pt-proxied':'1'})).status).toBe(502);
  expect(forwarded).toBe(0);expect(sideEffects).toBe(0);
});
