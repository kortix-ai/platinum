import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { suiteProven, type JobResult } from './run.ts';

// ─── what counts as proof ──────────────────────────────────────────────────

const tests = { name: 'Tests', jobs: { 'api-unit': {}, go: { strategy: { matrix: { module: ['hosts/host-agent', 'hosts/invm-agent'] } } } } };
// act's own result shapes (pinned act 0.2.89, recorded 2026-10-02): a called
// workflow's jobs are named `<caller job>/<workflow name>/<job name>`.
const passed: JobResult[] = [
  { job: 'api-unit', name: 'tests/Tests/api-unit', matrix: {}, result: 'success' },
  { job: 'go', name: 'tests/Tests/go (hosts/host-agent)-1', matrix: { module: 'hosts/host-agent' }, result: 'success' },
  { job: 'go', name: 'tests/Tests/go (hosts/invm-agent)-2', matrix: { module: 'hosts/invm-agent' }, result: 'success' },
  { job: 'deploy', name: 'Deploy Control Plane/deploy', matrix: {}, result: 'success' },
];

test('every job and matrix leg of the suite passing is proof, called or standalone', () => {
  expect(suiteProven(passed, tests)).toBe(true);
  expect(suiteProven(passed.map(r => ({ ...r, name: r.name.replace(/^tests\//, '') })), tests)).toBe(true);
});

test('a failed, cancelled or missing leg is not proof', () => {
  expect(suiteProven(passed.map((r, i) => (i === 1 ? { ...r, result: 'failure' as const } : r)), tests)).toBe(false);
  expect(suiteProven(passed.map((r, i) => (i === 0 ? { ...r, result: 'cancelled' as const } : r)), tests)).toBe(false);
  // A leg its `if:` skipped reports nothing at all.
  expect(suiteProven(passed.filter((_, i) => i !== 2), tests)).toBe(false);
  expect(suiteProven(passed.filter(r => r.job === 'deploy'), tests)).toBe(false);
});

test('jobs of other workflows never stand in for the suite', () => {
  const lookalikes = passed.map(r => ({ ...r, name: r.name.replace('/Tests/', '/Quality/') }));
  expect(suiteProven(lookalikes, tests)).toBe(false);
  expect(suiteProven(passed, undefined)).toBe(false);
  expect(suiteProven(passed, { name: 'Tests', jobs: {} })).toBe(false);
});

// ─── the workflow honours the receipt the way act was shown to ─────────────

test('deploy-cp skips only its tests on a receipt, and still refuses red tests', () => {
  const doc = Bun.YAML.parse(readFileSync(new URL('../../.github/workflows/deploy-cp.yml', import.meta.url), 'utf8')) as any;
  const squash = (s: string) => String(s).replace(/\s+/g, ' ').trim();
  expect(squash(doc.jobs.tests.if)).toBe("${{ vars.PT_TESTS_RECEIPT == '' }}");
  expect(squash(doc.jobs.deploy.if)).toBe("${{ !cancelled() && (needs.tests.result == 'success' || (needs.tests.result == 'skipped' && vars.PT_TESTS_RECEIPT != '')) }}");
  // Without its own condition smoke inherits the skip two levels up (act and GitHub both do).
  expect(squash(doc.jobs.smoke.if)).toBe("${{ !cancelled() && needs.deploy.result == 'success' }}");
  const guard = doc.jobs.deploy.steps.find((s: any) => s.name === 'Blocking suite for this SHA');
  expect(doc.jobs.deploy.steps.indexOf(guard)).toBe(1); // right after checkout, before anything touches a host
  expect(guard.run).toContain('infra/scripts/verify-tests-receipt.sh');
  expect(guard.env).toMatchObject({ RECEIPT: '${{ vars.PT_TESTS_RECEIPT }}', RECEIPT_SHA: '${{ vars.PT_TESTS_RECEIPT_SHA }}', CI_URL: '${{ vars.PLATINUM_CI_URL }}' });
});

test('deploy-hosts honours the same receipt and refuses to roll on red or unproven tests', () => {
  const doc = Bun.YAML.parse(readFileSync(new URL('../../.github/workflows/deploy-hosts.yml', import.meta.url), 'utf8')) as any;
  const squash = (s: string) => String(s).replace(/\s+/g, ' ').trim();
  expect(squash(doc.jobs.tests.if)).toBe("${{ vars.PT_TESTS_RECEIPT == '' }}");
  // freshness (push only) skips a roll a newer host-path commit supersedes; a
  // failed check stops the roll, a skipped one (dispatch) does not.
  expect(squash(doc.jobs.roll.if)).toBe("${{ !cancelled() && needs.freshness.result != 'failure' && needs.freshness.outputs.superseded_by == '' && (needs.tests.result == 'success' || (needs.tests.result == 'skipped' && vars.PT_TESTS_RECEIPT != '')) }}");
  expect(doc.jobs.roll.needs).toEqual(['tests', 'freshness']);
  expect(squash(doc.jobs.freshness.if)).toBe("${{ github.event_name == 'push' }}");
  const guard = doc.jobs.roll.steps.find((s: any) => s.name === 'Blocking suite for this SHA');
  expect(doc.jobs.roll.steps.indexOf(guard)).toBe(1); // right after checkout, before SSH or any host
  // A dispatch's environment input is bound to its branch before any host.
  const lane = doc.jobs.roll.steps.find((s: any) => s.name === 'The environment matches the branch');
  expect(doc.jobs.roll.steps.indexOf(lane)).toBe(2);
  expect(lane.run).toContain('Development:main|Staging:staging|Production:prod)');
  expect(guard.run).toContain('infra/scripts/verify-tests-receipt.sh');
  expect(guard.env).toMatchObject({ RECEIPT: '${{ vars.PT_TESTS_RECEIPT }}', RECEIPT_SHA: '${{ vars.PT_TESTS_RECEIPT_SHA }}', CI_URL: '${{ vars.PLATINUM_CI_URL }}' });
});

// ─── the controller end to end ─────────────────────────────────────────────

const SHA = 'c'.repeat(40);

// main and staging both move to SHA in one poll (a promotion). act is replaced
// by a fixture that answers the way the real act did for each variable state.
async function promotion(mode: 'green' | 'red' | 'partial' | 'configured') {
  const dir = mkdtempSync(join(tmpdir(), 'ci-receipt-'));
  const config = mkdtempSync(join(tmpdir(), 'ci-receipt-config-'));
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ branches: { main: 'a'.repeat(40), staging: 'a'.repeat(40) }, before: {}, pulls: {} }));
  if (mode === 'configured') writeFileSync(join(config, 'vars.env'), `PT_TESTS_RECEIPT="${'f'.repeat(32)}"\nPT_TESTS_RECEIPT_SHA="${SHA}"\nOTHER="kept"\n`);
  const github = new URL('./github.ts', import.meta.url).pathname;
  const runner = new URL('./run.ts', import.meta.url).pathname;
  const controller = new URL('./controller.ts', import.meta.url).pathname;
  const program = `
import {mock} from 'bun:test';
const mode=${JSON.stringify(mode)},SHA=${JSON.stringify(SHA)};let finals=0;
const files={
 '.github/workflows/deploy-cp.yml':{name:'Deploy Control Plane',on:{push:{branches:['main','staging','prod']}},jobs:{
   tests:{if:"\${{ vars.PT_TESTS_RECEIPT == '' }}",uses:'./.github/workflows/tests.yml'},
   deploy:{needs:'tests','runs-on':'ubuntu-latest'},smoke:{needs:'deploy',uses:'./.github/workflows/smoke.yml'}}},
 '.github/workflows/tests.yml':${JSON.stringify(tests)},
 '.github/workflows/smoke.yml':{name:'Smoke',on:{workflow_call:{}},jobs:{smoke:{'runs-on':'ubuntu-latest'}}},
};
files['.github/workflows/tests.yml'].on={workflow_call:{}};
mock.module(${JSON.stringify(github)},()=>({GitHub:class{
 async api(method,path){
  if(path.includes('contents/.github/workflows?'))return Object.keys(files).map(p=>({name:p.split('/').at(-1),path:p}));
  const p=decodeURIComponent(path.split('/contents/')[1].split('?')[0]);
  return {content:Buffer.from(JSON.stringify(files[p])).toString('base64')};
 }
 async branchHead(){return SHA;} async openPulls(){return [];} async changedFiles(){return ['apps/api/x.ts'];} async statuses(){return [];}
 async setStatus(sha,context,state,description){
  console.log(JSON.stringify({test:'status',context,state,description}));
  if(state!=='pending'&&++finals===2)process.emit('SIGTERM');
 }
}}));
const real=await import(${JSON.stringify(runner)});
mock.module(${JSON.stringify(runner)},()=>({...real,runUnit:async(pt,input)=>{
 const receipt=input.vars.PT_TESTS_RECEIPT;
 console.log(JSON.stringify({test:'start',ref:input.ref,receipt:receipt??null,receiptSha:input.vars.PT_TESTS_RECEIPT_SHA??null,other:input.vars.OTHER??null}));
 const legs=[{job:'api-unit',name:'tests/Tests/api-unit',matrix:{},result:mode==='red'?'failure':'success'},
  {job:'go',name:'tests/Tests/go (hosts/host-agent)-1',matrix:{module:'hosts/host-agent'},result:'success'},
  ...(mode==='partial'?[]:[{job:'go',name:'tests/Tests/go (hosts/invm-agent)-2',matrix:{module:'hosts/invm-agent'},result:'success'}])];
 if(mode==='red'&&!receipt)return {ok:false,jobs:legs,log:''};
 const tail=[{job:'deploy',name:'Deploy Control Plane/deploy',matrix:{},result:'success'},{job:'smoke',name:'smoke/Smoke/smoke',matrix:{},result:'success'}];
 return {ok:true,jobs:receipt?tail:[...legs,...tail],log:''};
}}));
await import(${JSON.stringify(controller)});
`;
  const child = Bun.spawn(['bun', '-e', program], { env: {
    ...process.env, GH_REPO: 'fixture/repo', GH_TOKEN: 'fixture', PT_TOKEN: 'fixture', PT_API_URL: 'https://fixture.invalid',
    CI_DATA_DIR: dir, CI_CONFIG_DIR: config, CI_BRANCHES: 'main,staging', CI_PORT: '0', MAX_CONCURRENT: '1', POLL_MS: '10',
  }, stdout: 'pipe', stderr: 'pipe' });
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  try {
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect({ code: await child.exited, err }).toEqual({ code: 0, err: '' });
    const events = out.split('\n').filter(Boolean).map(s => JSON.parse(s)).filter(s => s.test);
    mkdirSync(join(dir, 'runs'), { recursive: true });
    const runs = readdirSync(join(dir, 'runs')).map(f => JSON.parse(readFileSync(join(dir, 'runs', f), 'utf8')));
    const byRef = (ref: string) => runs.find(r => r.ref === `refs/heads/${ref}`);
    return { starts: events.filter(e => e.test === 'start'), finals: events.filter(e => e.test === 'status' && e.state !== 'pending'), main: byRef('main'), staging: byRef('staging') };
  } finally { clearTimeout(timer); child.kill(); rmSync(dir, { recursive: true, force: true }); rmSync(config, { recursive: true, force: true }); }
}

test('a promotion deploys on the receipt of the run that tested its exact SHA', async () => {
  const r = await promotion('green');
  expect(r.starts.map(s => [s.ref, s.receipt, s.receiptSha])).toEqual([['refs/heads/main', null, null], ['refs/heads/staging', r.main.id, SHA]]);
  expect(r.main).toMatchObject({ conclusion: 'success', testsPassed: true });
  expect(r.main.testsReceipt).toBeUndefined();
  // The reused run can never vouch for a later one.
  expect(r.staging).toMatchObject({ conclusion: 'success', testsReceipt: r.main.id });
  expect(r.staging.testsPassed).toBeUndefined();
  const staged = r.finals.find(f => f.context.endsWith('@ staging'));
  expect(staged.state).toBe('success');
  expect(staged.description).toContain(`tests passed in run ${r.main.id.slice(0, 8)}`);
});

test.each(['red', 'partial'] as const)('after a %s suite the promotion runs the whole suite itself', async mode => {
  const r = await promotion(mode);
  expect(r.starts.map(s => s.receipt)).toEqual([null, null]);
  expect(r.main.testsPassed).toBeUndefined();
});

test('a receipt typed into the controller config is ignored; other variables still flow', async () => {
  const r = await promotion('configured');
  expect(r.starts[0]).toMatchObject({ ref: 'refs/heads/main', receipt: null, receiptSha: null, other: 'kept' });
});
