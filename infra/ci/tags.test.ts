import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitHub } from './github';
import { workflowTriggered } from './triggers';

const workflowOn = (file: string) =>
  (Bun.YAML.parse(readFileSync(new URL(`../../.github/workflows/${file}`, import.meta.url), 'utf8')) as { on: unknown }).on;

test('a release tag starts release-sdks and no branch workflow', () => {
  const tag = { name: 'push' as const, tag: 'platinum-cli-v0.6.0' };
  expect(workflowTriggered(workflowOn('release-sdks.yml'), tag)).toBe(true);
  for (const f of ['deploy-cp.yml', 'deploy-hosts.yml', 'quality.yml', 'secret-scan.yml', 'sdk-ci.yml', 'tests.yml']) {
    expect([f, workflowTriggered(workflowOn(f), tag)]).toEqual([f, false]);
  }
  expect(workflowTriggered(workflowOn('release-sdks.yml'), { name: 'push', tag: 'platinum-mastra-v0.1.0' })).toBe(true);
  expect(workflowTriggered(workflowOn('release-sdks.yml'), { name: 'push', tag: 'platinum-deepagents-v0.1.0' })).toBe(true);
  expect(workflowTriggered(workflowOn('release-sdks.yml'), { name: 'push', tag: 'v1.0.0' })).toBe(false);
  expect(workflowTriggered(workflowOn('release-sdks.yml'), { name: 'push', branch: 'main', changed: null })).toBe(false);
  // A bare push block fires for a tag on GitHub; here it never does.
  expect(workflowTriggered({ push: null }, tag)).toBe(false);
  expect(workflowTriggered({ push: { paths: ['packages/**'] } }, tag)).toBe(false);
  expect(workflowTriggered({ push: { 'tags-ignore': ['nightly-*'] } }, tag)).toBe(true);
});

test('tags() names the commit, dereferencing an annotated tag once', async () => {
  const gh = new GitHub('fixture/repo', 'fixture');
  const paths: string[] = [];
  gh.api = async <T>(_method: string, path: string): Promise<T> => {
    paths.push(path);
    if (path.endsWith('/git/matching-refs/tags/')) return [
      { ref: 'refs/tags/platinum-cli-v0.6.0', object: { sha: 'c1', type: 'commit' } },
      { ref: 'refs/tags/platinum-sdk-v0.8.0', object: { sha: 't1', type: 'tag' } },
    ] as T;
    if (path.endsWith('/git/tags/t1')) return { object: { sha: 'c2', type: 'commit' } } as T;
    throw new Error(`unexpected ${path}`);
  };
  const want = [{ name: 'platinum-cli-v0.6.0', sha: 'c1' }, { name: 'platinum-sdk-v0.8.0', sha: 'c2' }];
  expect(await gh.tags()).toEqual(want);
  expect(await gh.tags()).toEqual(want);
  expect(paths.filter(p => p.endsWith('/git/tags/t1'))).toHaveLength(1);
});

// The real controller loop in a subprocess, as controller.test.ts does: GitHub
// and the sandbox runner are fixtures, nothing leaves the process.
async function tagScenario(seeded: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'ci-tags-'));
  const config = join(dir, 'config');
  mkdirSync(config);
  writeFileSync(join(config, 'Release.secrets.env'), 'NPM_TOKEN="fixture-npm"\n');
  writeFileSync(join(config, 'Development.secrets.env'), 'DOTENV_PRIVATE_KEY="fixture-dev"\n');
  if (seeded) writeFileSync(join(dir, 'state.json'), JSON.stringify({ branches: {}, before: {}, pulls: {}, tags: { 'platinum-cli-v0.5.0': 'old' } }));
  const github = new URL('./github.ts', import.meta.url).pathname;
  const runner = new URL('./run.ts', import.meta.url).pathname;
  const controller = new URL('./controller.ts', import.meta.url).pathname;
  const release = readFileSync(new URL('../../.github/workflows/release-sdks.yml', import.meta.url), 'utf8');
  const program = `
import {mock} from 'bun:test';
let polls=0;
mock.module(${JSON.stringify(github)},()=>({GitHub:class{
 async api(method,path){if(path.includes('contents/.github/workflows?'))return [{name:'release-sdks.yml',path:'.github/workflows/release-sdks.yml'}];return {content:Buffer.from(${JSON.stringify(release)}).toString('base64')};}
 async tags(){polls++;
  if(polls>3)process.emit('SIGTERM');
  return polls===1?[{name:'platinum-cli-v0.5.0',sha:'old'}]:[{name:'platinum-cli-v0.5.0',sha:'old'},{name:'platinum-cli-v0.6.0',sha:'new'},{name:'unrelated',sha:'new'}];}
 async openPulls(){return [];} async changedFiles(){return [];} async statuses(){return [];}
 async setStatus(sha,context,state,description){console.log(JSON.stringify({test:'status',sha,context,state}));}
}}));
const real=await import(${JSON.stringify(runner)});
mock.module(${JSON.stringify(runner)},()=>({...real,runUnit:async(pt,input)=>{
 console.log(JSON.stringify({test:'start',sha:input.sha,ref:input.ref,event:input.event,payloadRef:input.payload.ref,npm:input.secrets.NPM_TOKEN??null,dev:input.secrets.DOTENV_PRIVATE_KEY??null}));
 return {ok:true,jobs:[{job:'resolve',name:'Release SDKs/resolve',matrix:{},result:'success'}],log:''};
}}));
await import(${JSON.stringify(controller)});
`;
  const child = Bun.spawn(['bun', '-e', program], { env: {
    ...process.env, GH_REPO: 'fixture/repo', GH_TOKEN: 'fixture', PT_TOKEN: 'fixture', PT_API_URL: 'https://fixture.invalid',
    CI_DATA_DIR: dir, CI_CONFIG_DIR: config, CI_BRANCHES: '', CI_PORT: '0', MAX_CONCURRENT: '1', POLL_MS: '10',
  }, stdout: 'pipe', stderr: 'pipe' });
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  try {
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect({ code: await child.exited, err }).toEqual({ code: 0, err: '' });
    const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
    return { events: out.split('\n').filter(Boolean).map(s => JSON.parse(s)).filter(s => s.test), state };
  } finally { clearTimeout(timer); child.kill(); rmSync(dir, { recursive: true, force: true }); }
}

test('a new release tag publishes once, with the Release credentials only', async () => {
  const { events, state } = await tagScenario(true);
  const starts = events.filter(e => e.test === 'start');
  expect(starts).toEqual([{ test: 'start', sha: 'new', ref: 'refs/tags/platinum-cli-v0.6.0', event: 'push', payloadRef: 'refs/tags/platinum-cli-v0.6.0', npm: 'fixture-npm', dev: null }]);
  expect(events.filter(e => e.test === 'status' && e.state === 'success').map(e => e.context))
    .toEqual(['Platinum / Release SDKs @ platinum-cli-v0.6.0']);
  expect(state.tags).toEqual({ 'platinum-cli-v0.5.0': 'old', 'platinum-cli-v0.6.0': 'new', unrelated: 'new' });
});

test('first sight records the existing tags and publishes nothing', async () => {
  const { events, state } = await tagScenario(false);
  // Poll 1 is the baseline. Poll 2's new tag still publishes, exactly once.
  expect(events.filter(e => e.test === 'start').map(e => e.ref)).toEqual(['refs/tags/platinum-cli-v0.6.0']);
  expect(Object.keys(state.tags).sort()).toEqual(['platinum-cli-v0.5.0', 'platinum-cli-v0.6.0', 'unrelated']);
});
