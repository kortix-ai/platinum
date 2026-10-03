import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Exercise the real controller loop in an isolated subprocess: no module mocks
// escape to other tests, and GitHub/VM calls never leave the fixture.
async function scenario(mode: string) {
  const dir = mkdtempSync(join(tmpdir(), 'ci-controller-'));
  if (mode === 'baseline' || mode === 'resume') {
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ branches: {}, before: {}, pulls: { '1': 'old' } }));
    if (mode === 'resume') {
      mkdirSync(join(dir, 'runs'));
      writeFileSync(join(dir, 'runs', 'a'.repeat(32) + '.json'), JSON.stringify({ id: 'a'.repeat(32), sha: 'old', ref: 'refs/pull/1/head', status: 'running', workflows: ['.github/workflows/tests.yml'] }));
    }
  }
  const github = new URL('./github.ts', import.meta.url).pathname;
  const runner = new URL('./run.ts', import.meta.url).pathname;
  const controller = new URL('./controller.ts', import.meta.url).pathname;
  const program = `
import {mock} from 'bun:test';
const mode=${JSON.stringify(mode)},repo='fixture/repo';let polls=0,finals=0;const statuses=new Map();
const workflow={name:'Fixture',on:{pull_request:{}},jobs:{one:{'runs-on':'ubuntu-latest'},...(mode==='cleanup'?{}:{two:{'runs-on':'ubuntu-latest'}})}};
const pr=sha=>({number:1,head:{sha,repo:{full_name:repo},ref:'feature'},base:{sha:'base',ref:'main'},title:'fixture',user:{login:'fixture'},draft:mode==='draft'||(mode==='draft-later'&&polls>1),labels:mode==='unlabelled'||(mode==='remove-label'&&polls>1)||(mode==='add-label'&&polls===1)||(mode==='retry'&&polls===2)?[]:[{name:'ready-for-test'},...(mode==='unrelated-label'&&polls>1?[{name:'docs'}]:[])]});
mock.module(${JSON.stringify(github)},()=>({GitHub:class{
 async api(method,path){if(path.includes('contents/.github/workflows?'))return [{name:'tests.yml',path:'.github/workflows/tests.yml'}];return {content:Buffer.from(JSON.stringify(workflow)).toString('base64')};}
  async openPulls(){polls++;if(['baseline','unlabelled','draft'].includes(mode)&&polls>1||mode==='unrelated-label'&&polls>2)process.emit('SIGTERM');return mode==='close'&&polls>1?[]:[pr(mode==='supersede'&&polls>1?'new':'old')];}
 async tags(){return [];} async changedFiles(){return ['app.ts'];} async statuses(){return mode==='retry'?[...statuses.values()]:[];}
 async setStatus(sha,context,state,description){
  console.log(JSON.stringify({test:'status',sha,context,state,description}));
  statuses.set(context,{context,state,created_at:new Date().toISOString()});
  if(mode!=='unrelated-label'&&state!=='pending' && (mode!=='supersede'||sha==='new') && ++finals===(mode==='cleanup'?1:mode==='retry'?4:2)) process.emit('SIGTERM');
 }
}}));
const real=await import(${JSON.stringify(runner)});
mock.module(${JSON.stringify(runner)},()=>({...real,runUnit:async(pt,input)=>{
  console.log(JSON.stringify({test:'start',sha:input.sha,job:input.unit.job,labels:input.payload.pull_request.labels,draft:input.payload.pull_request.draft}));
 if(mode==='cleanup')return {ok:false,jobs:[{job:'one',name:'Fixture/one',matrix:{},result:'success'}],log:'fixture passed',cleanupError:'delete unavailable'};
 if(mode==='shutdown')process.emit('SIGTERM');
   if(!['resume','add-label','retry','unrelated-label'].includes(mode)&&input.sha==='old'&&!input.signal.aborted)await new Promise(resolve=>input.signal.addEventListener('abort',resolve,{once:true}));
 return {ok:!input.signal.aborted,cancelled:input.signal.aborted,jobs:['one','two'].map(job=>({job,name:'Fixture/'+job,matrix:{},result:input.signal.aborted?'cancelled':'success'})),log:''};
}}));
await import(${JSON.stringify(controller)});
`;
  const child = Bun.spawn(['bun', '-e', program], { env: {
    ...process.env, GH_REPO: 'fixture/repo', GH_TOKEN: 'fixture', PT_TOKEN: 'fixture', PT_API_URL: 'https://fixture.invalid',
    CI_DATA_DIR: dir, CI_CONFIG_DIR: '', CI_BRANCHES: '', CI_PULLS: '1', CI_PORT: '0', MAX_CONCURRENT: '1', POLL_MS: '10',
  }, stdout: 'pipe', stderr: 'pipe' });
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  try {
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect({ code: await child.exited, err }).toEqual({ code: 0, err: '' });
    return out.split('\n').filter(Boolean).map(s => JSON.parse(s)).filter(s => s.test);
  } finally { clearTimeout(timer); child.kill(); rmSync(dir, { recursive: true, force: true }); }
}

test.each(['close', 'shutdown'])('%s cancels the one guest shared by all checks', async mode => {
  const events = await scenario(mode);
  expect(events.filter(e => e.test === 'start')).toHaveLength(1);
  expect(events.filter(e => e.test === 'status' && e.state === 'error')).toHaveLength(2);
});

test('a superseded PR guest is cancelled and the new head uses one guest for both checks', async () => {
  const events = await scenario('supersede');
  expect(events.filter(e => e.test === 'start' && e.sha === 'old')).toHaveLength(1);
  expect(events.filter(e => e.test === 'start' && e.sha === 'new')).toHaveLength(1);
  expect(events.filter(e => e.test === 'status' && e.sha === 'new' && e.state === 'success')).toHaveLength(2);
});

test('cleanup failure overrides a successful act job when posting a commit status', async () => {
  const events = await scenario('cleanup');
  expect(events.some(e => e.test === 'status' && e.state === 'success')).toBe(false);
  expect(events.find(e => e.test === 'status' && e.state === 'error')?.description).toContain('Cleanup failed');
});

test('starting from a recorded PR baseline allocates nothing until a new head arrives', async () => {
  const events = await scenario('baseline');
  expect(events.filter(e => e.test === 'start')).toHaveLength(0);
  expect(events.filter(e => e.test === 'status')).toHaveLength(0);
});

test('an interrupted durable PR receipt is retried after restart despite the recorded head', async () => {
  const events = await scenario('resume');
  expect(events.filter(e => e.test === 'start')).toHaveLength(1);
  expect(events.filter(e => e.test === 'status' && e.state === 'success')).toHaveLength(2);
});

test.each(['unlabelled', 'draft'])('%s PRs allocate no sandbox and publish no fake green checks', async mode => {
  const events = await scenario(mode);
  expect(events).toEqual([]);
});

test('adding ready-for-test admits the existing head and forwards the label to workflow job guards', async () => {
  const events = await scenario('add-label');
  const starts = events.filter(e => e.test === 'start');
  expect(starts).toHaveLength(1);
  expect(starts[0].labels).toEqual([{ name: 'ready-for-test' }]);
  expect(starts[0].draft).toBe(false);
  expect(events.filter(e => e.test === 'status' && e.state === 'success')).toHaveLength(2);
});

test.each(['remove-label', 'draft-later'])('%s cancels the active guest through normal cleanup', async mode => {
  const events = await scenario(mode);
  expect(events.filter(e => e.test === 'start')).toHaveLength(1);
  expect(events.filter(e => e.test === 'status' && e.state === 'error')).toHaveLength(2);
});

test('remove/re-add retries the same SHA even after successful commit statuses', async () => {
  const events = await scenario('retry');
  expect(events.filter(e => e.test === 'start' && e.sha === 'old')).toHaveLength(2);
  expect(events.filter(e => e.test === 'status' && e.state === 'success')).toHaveLength(4);
});

test('changing unrelated labels does not rerun a tested head', async () => {
  const events = await scenario('unrelated-label');
  expect(events.filter(e => e.test === 'start')).toHaveLength(1);
});
