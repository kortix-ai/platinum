import { afterEach, describe, expect, test } from 'bun:test';
import type { ProcLogs } from '../invmAgent';
import { redact } from './redact';
import { DRAIN, NOT_READ, ONE_LINE, procEnd } from './procEnd';

const was = { ...DRAIN };
afterEach(() => { Object.assign(DRAIN, was); });
const reply = (o: Partial<ProcLogs> & { text?: string }): ProcLogs => ({
  ok: true, stdout: Buffer.from(o.text ?? ''), stderr: Buffer.alloc(0), stdout_offset: 0, stderr_offset: 0,
  stdout_dropped: 0, stderr_dropped: 0, running: false, drained: true, exit_code: 0, timed_out: false, ...o,
});
/** A VM that answers with these, one after the other, and with the last one from then on. */
const vm = (...answers: (Partial<ProcLogs> & { text?: string } | Error)[]) => {
  const limits: number[] = [];
  return { limits, read: async (limit: number) => {
    const a = answers[Math.min(limits.push(limit), answers.length) - 1]!;
    if (a instanceof Error) throw a;
    return reply(a);
  } };
};

describe('how a command in a VM ended', () => {
  test('null while it runs, and lost when the VM does not know it', async () => {
    expect(await procEnd(vm({ running: true, drained: false }).read)).toBeNull();
    expect(await procEnd(vm({ ok: false, error: 'unknown handle' }).read)).toEqual({ lost: 'unknown handle' });
  });

  test('the output is read after the VM says that all of it is there', async () => {
    DRAIN.everyMs = 1;
    // It has ended; its last words are still on their way when it is asked, twice.
    const v = vm({ drained: false }, { drained: false }, { drained: true }, { text: 'first\nlast words\n' });
    expect(await procEnd(v.read)).toEqual({ exitCode: 0, timedOut: false, output: 'first\nlast words\n' });
    expect(v.limits).toEqual([1, 1, 1, 1024 * 1024]);
  });

  test('something that holds the output open is not waited for without end', async () => {
    Object.assign(DRAIN, { maxMs: 30, everyMs: 5 });
    const from = Date.now();
    expect(await procEnd(vm({ drained: false, text: 'so far\n', exit_code: 3 }).read)).toEqual({ exitCode: 3, timedOut: false, output: 'so far\n' });
    expect(Date.now() - from).toBeLessThan(1_000);
  });

  test('where the beginning is gone it begins at a line, so no half of a secret stays', async () => {
    const secret = 'abcdefghijklmnopqrstuvwxyz0123456789';
    const got = await procEnd(vm({}, { stdout_dropped: 7, text: `${secret.slice(20)} sent\nwith ${secret}\n` }).read);
    expect(redact((got as { output: string }).output, [secret])).toBe('with [REDACTED]\n');
    expect(await procEnd(vm({}, { stdout_dropped: 7, text: secret.slice(20) }).read)).toMatchObject({ output: ONE_LINE });
  });

  test('a read that fails says so, shows no part, and how it ended is kept', async () => {
    for (const bad of [{ ok: false, error: 'gone' }, new Error('timeout')]) {
      expect(await procEnd(vm({ text: 'f', exit_code: 4, timed_out: true }, bad).read)).toEqual({ exitCode: 4, timedOut: true, output: NOT_READ });
    }
  });
});
