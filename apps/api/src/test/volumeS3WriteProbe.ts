// One volume S3 whole-file write, for volumeS3.write.test.ts: the parts sizes
// in argv, a block volume behind a stand-in files API that lacks every block.
// Exits 0 when every block of the file was sent and the plan committed.
//
// A child process because the failure it guards is a write that never ends
// and holds the event loop: no timer in that process fires, so only a parent
// can see the deadline pass.
import { createHash } from 'node:crypto';
import { __writeToVolumeForTests } from '../api/volumeS3';
import { SINGLE_PUT_MAX_BYTES } from '../vol/limits';

const MiB = 1024 * 1024;
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
// --create-only: the S3 request carries If-None-Match: *, so the plan and its
// commit are bound to the volume's head (base_id = stat('/').commit_id).
const createOnly = process.argv.includes('--create-only');
const sizes = process.argv.slice(2).filter((a) => !a.startsWith('--')).map(Number);
const HEAD = 'c0ffee00head';

function source(n: number, seed: number): Uint8Array {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = (i * 31 + seed + (i >>> 20)) & 0xff;
  return b;
}

const parts = sizes.map((n, i) => source(n, i));
const all = new Uint8Array(sizes.reduce((a, b) => a + b, 0));
let o = 0;
for (const p of parts) { all.set(p, o); o += p.byteLength; }
if (all.byteLength <= SINGLE_PUT_MAX_BYTES) { console.error('the file must be past one single PUT'); process.exit(2); }
const want = new Set<string>();
for (let i = 0; i < all.byteLength; i += MiB) want.add(sha(all.subarray(i, i + MiB)));

const got = new Set<string>();
let committed = false;
// base_id as the files API takes it (vol/validate.ts baseIdField): absent or
// null, or a non-empty string; at the commit, when sent, the plan's own
// (400 base_mismatch). Anything else is the API's 400.
const baseIdProblem = (v: unknown) => v === undefined || v === null || (typeof v === 'string' && v) ? null : 'base_id must be a commit id';
let planBase: unknown;
const dispatch = async (req: Request): Promise<Response> => {
  const p = new URL(req.url).pathname.replace(/^\/v1\/volumes\/vol/, '');
  if (req.method === 'POST' && p === '/files/upload') {
    const { files, base_id } = await req.json() as { files: Array<{ blocks: string[] }>; base_id?: unknown };
    const bad = baseIdProblem(base_id);
    if (bad) return Response.json({ error: bad, code: 'bad_request' }, { status: 400 });
    planBase = base_id ?? null;
    return Response.json({ upload_id: 'up1', missing: files[0]!.blocks });
  }
  const put = /^\/files\/upload\/up1\/blocks\/([0-9a-f]{64})$/.exec(p);
  if (req.method === 'PUT' && put) {
    const b = new Uint8Array(await req.arrayBuffer());
    if (sha(b) !== put[1]) return new Response('block does not match its hash', { status: 400 });
    got.add(put[1]!);
    return new Response(null, { status: 204 });
  }
  if (req.method === 'POST' && p === '/files/upload/up1/commit') {
    const { base_id } = await req.json() as { base_id?: unknown };
    const bad = baseIdProblem(base_id) ?? (base_id != null && base_id !== planBase ? `base_mismatch: ${JSON.stringify(base_id)} is not the plan's ${JSON.stringify(planBase)}` : null);
    if (bad) return Response.json({ error: bad, code: 'bad_request' }, { status: 400 });
    committed = true;
    return Response.json({ commit_id: 'mine' });
  }
  if (req.method === 'GET' && p === '/files/stat') {
    const q = new URL(req.url).searchParams;
    if (q.get('path') === '/') return Response.json({ type: 'dir', size: 0, commit_id: HEAD });
    return Response.json({ type: 'file', size: all.byteLength, version: q.get('at') === 'mine' ? 'v-new' : 'other-writer' });
  }
  return new Response(`unexpected ${req.method} ${p}`, { status: 500 });
};

const segments = parts.map((p) => ({ open: () => new Response(p).body!, size: p.byteLength }));
const version = await __writeToVolumeForTests(dispatch, { fsType: 'ext4' }, '/f.bin', segments, null, createOnly ? { 'if-none-match': '*' } : undefined);
const missing = [...want].filter((s) => !got.has(s)).length;
const wantBase = createOnly ? HEAD : null;
if (version !== 'v-new' || !committed || missing || got.size !== want.size || planBase !== wantBase) {
  console.error(`version=${version} committed=${committed} missing=${missing} sent=${got.size}/${want.size} plan base_id=${JSON.stringify(planBase)} want ${JSON.stringify(wantBase)}`);
  process.exit(1);
}
console.log('ok');
process.exit(0);
