// Writing a file of more than one single PUT to a block volume when the
// blocks' hashes are not known up front (an unaligned multipart complete, a
// CopyObject from another volume): one pass hashes the source, then the
// missing blocks are read from it again. That second read once reopened the
// whole file through itself without end and held the control plane's event
// loop, so the write runs in a child (test/volumeS3WriteProbe.ts) the test
// can give a deadline.
import { expect, test } from 'bun:test';
import { SINGLE_PUT_MAX_BYTES } from '../vol/limits';

const MiB = 1024 * 1024;
const PROBE = new URL('../test/volumeS3WriteProbe.ts', import.meta.url).pathname;

async function writes(sizes: number[], flags: string[] = []): Promise<void> {
  const child = Bun.spawn([process.execPath, PROBE, ...flags, ...sizes.map(String)], { stdout: 'pipe', stderr: 'pipe' });
  const deadline = setTimeout(() => child.kill(9), 20_000);
  const code = await child.exited;
  clearTimeout(deadline);
  const out = await new Response(child.stdout).text();
  const err = await new Response(child.stderr).text();
  expect({ code, out: out.trim().split('\n').pop(), err: code === 0 ? '' : err.slice(-2000) }).toEqual({ code: 0, out: 'ok', err: '' });
}

test('an unaligned multipart complete past one PUT sends every block of the file', async () => {
  await writes([20 * MiB + 3, 25 * MiB, 20 * MiB + 5]);
}, 30_000);

test('a copy from another volume past one PUT (one source, hashes unknown) sends every block', async () => {
  await writes([SINGLE_PUT_MAX_BYTES + MiB + 7]);
}, 30_000);

// If-None-Match: * binds the plan and its commit to the volume's head: both
// must send that commit id as base_id (before: the commit sent a block count,
// and the files API answered 400 "base_id must be a commit id").
test('a create-only write past one PUT plans and commits on the head commit', async () => {
  await writes([20 * MiB + 3, 25 * MiB, 20 * MiB + 5], ['--create-only']);
}, 30_000);
