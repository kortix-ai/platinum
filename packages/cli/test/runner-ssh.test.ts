// pt runner ssh: which job a reference names, and which VM took it.
import { describe, expect, test } from 'bun:test';
import { vmForJob, type RunnerVm } from '../src/commands/runner';
import { parseJobRef } from '../src/commands/runnerRuns';

describe('parseJobRef', () => {
  test('a plain id', () => expect(parseJobRef(' 61234567890 ')).toBe(61234567890));
  test('a GitHub job URL, with or without a query or fragment', () => {
    expect(parseJobRef('https://github.com/acme/app/actions/runs/111/job/222')).toBe(222);
    expect(parseJobRef('https://github.com/acme/app/actions/runs/111/job/222?pr=7#step:3:10')).toBe(222);
    expect(parseJobRef('https://github.com/acme/app/actions/runs/111/attempts/2/job/222')).toBeNull();
  });
  test('a URL carrying ?job=', () => expect(parseJobRef('https://platinum.dev/dashboard/runners/runs/1?job=333')).toBe(333));
  test('anything else', () => {
    expect(parseJobRef('https://github.com/acme/app/actions/runs/111')).toBeNull();
    expect(parseJobRef('sbx_abc')).toBeNull();
    expect(parseJobRef('')).toBeNull();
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
