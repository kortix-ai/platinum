// pt runner ssh: which job a reference names, and which VM took it.
import { describe, expect, test } from 'bun:test';
import { vmForJob, type RunnerVm } from '../src/commands/runner';
import { parseJobRef, parseRunRef } from '../src/commands/runnerRef';

const WEB = 'https://platinum.dev';
const gh = 'https://github.com/acme/app/actions/runs/111';

describe('which job or run', () => {
  test('a plain id', () => {
    expect(parseJobRef(' 61234567890 ', WEB)).toEqual({ job: 61234567890 });
    for (const s of ['0', '0x10', '1e3', '-1', '99999999999999999999', 'sbx_abc', '']) expect([s, parseJobRef(s, WEB), parseRunRef(s, WEB)]).toEqual([s, null, null]);
  });
  test('a github.com URL, with or without a query or fragment', () => {
    for (const s of [`${gh}/job/222`, `${gh}/job/222/`, `${gh}/job/222?pr=7#step:3:10`]) {
      expect(parseJobRef(s, WEB)).toEqual({ repo: 'acme/app', run: 111, job: 222 });
      expect(parseRunRef(s, WEB)).toEqual({ repo: 'acme/app', run: 111, job: 222 });
    }
    expect(parseRunRef(`${gh}/attempts/2`, WEB)).toEqual({ repo: 'acme/app', run: 111, attempt: 2 });
    expect([parseJobRef(gh, WEB), parseJobRef(`${gh}/attempts/2/job/222`, WEB)]).toEqual([null, null]);
  });
  test("this profile's dashboard with ?job=", () => {
    expect(parseJobRef('https://platinum.dev/dashboard/runners/runs/1?job=333', WEB)).toEqual({ job: 333, run: 1 });
    expect(parseJobRef('https://platinum.dev/dashboard?job=333', WEB)).toEqual({ job: 333 });
    expect(parseJobRef('https://platinum.dev/dashboard/runners/runs?job=333', WEB)).toEqual({ job: 333 });
    expect(parseJobRef('https://platinum.dev/dashboard/runners/runs/?job=333', WEB)).toBeNull();
    expect(parseJobRef('https://dev.platinum.dev/dashboard?job=333', WEB)).toBeNull();
    for (const run of ['', '/', '/1', 'abc', '1x', '0', '-1', '99999999999999999999']) expect([run, parseJobRef(`https://platinum.dev/dashboard/runners/runs/${run}?job=333`, WEB)]).toEqual([run, null]);
  });
  test('any other address', () => {
    for (const s of ['http://github.com/acme/app/actions/runs/111/job/222', 'https://github.com.example.com/acme/app/actions/runs/111/job/222', 'https://example.com/?job=3',
      'https://me:pw@github.com/acme/app/actions/runs/111/job/222', 'https://github.com/x/acme/app/actions/runs/111/job/222', '/runs/5', 'https://platinum.dev/docs?job=3']) {
      expect([s, parseJobRef(s, WEB), parseRunRef(s, WEB)]).toEqual([s, null, null]);
    }
  });
});

describe('vmForJob', () => {
  const vm = (over: Partial<RunnerVm>): RunnerVm => ({ sandbox_id: 'sbx_1', job_id: null, state: 'busy', repo: 'acme/app', label: 'platinum-4vcpu-ubuntu-2404', ...over });
  test('the first VM with that job and a sandbox (live VMs come first)', () => {
    const vms = [vm({ sandbox_id: null, job_id: 5 }), vm({ sandbox_id: 'sbx_live', job_id: 5 }), vm({ sandbox_id: 'sbx_old', job_id: 5, state: 'gone' })];
    expect(vmForJob(vms, 5)?.sandbox_id).toBe('sbx_live');
  });
  test('a job id that arrives as a string still matches', () => expect(vmForJob([vm({ job_id: '9' })], 9)?.sandbox_id).toBe('sbx_1'));
  test('no VM took the job', () => expect(vmForJob([vm({ job_id: 4 }), vm({ job_id: null })], 5)).toBeNull());
});
