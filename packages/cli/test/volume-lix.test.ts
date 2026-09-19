// Offline tests for the EXPERIMENTAL `pt volume sync|history|branches|restore`
// commands. The one property that matters here: an UNPROVEN durability barrier
// exits non-zero and says so. It is never rendered as a success.
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');

const SYNC = {
  mode: 'partial_replica', state: 'running', applied_cursor: 7, observed_cursor: 9,
  failures: {}, terminal_error: null, local_head_commit_id: 'c9',
  last_proven_remote_commit_id: 'c4', last_proven_at: '2026-09-19T00:00:00Z', unproven_commits: 3,
};

let server: ReturnType<typeof Bun.serve> | undefined;
let apiUrl = '';
const seen: Array<{ method: string; path: string; body: unknown }> = [];

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = req.method === 'GET' ? null : await req.json().catch(() => null);
      seen.push({ method: req.method, path: url.pathname, body });
      const json = (status: number, payload: unknown) =>
        new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
      if (url.pathname === '/v1/volumes/vol_lix/sync') return json(200, SYNC);
      if (url.pathname === '/v1/volumes/vol_lix/sync/barrier') {
        return json(200, { proven: true, commit_id: 'c9', method: 'remote_read_back', elapsed_ms: 412, verified_files: 1 });
      }
      if (url.pathname === '/v1/volumes/vol_unproven/sync/barrier') {
        return json(504, {
          error: 'durability could not be proven', code: 'lix_durability_unproven', proven: false,
          commit_id: 'c9', elapsed_ms: 30000,
          reason: 'the commit was not observable on the server within the barrier timeout',
        });
      }
      if (url.pathname === '/v1/volumes/vol_silent/sync/barrier') return json(200, { commit_id: 'c9', elapsed_ms: 11 });
      if (url.pathname === '/v1/volumes/vol_lix/history') {
        return json(200, { volume_id: 'vol_lix', entries: [
          { commit_id: 'c9', previous_commit_id: 'c4', change_type: 'modified', path: 'a.txt', previous_path: 'a.txt', affected_path: 'a.txt', size_bytes: 41, is_checkpoint: true, created_at: '2026-09-19T00:00:00Z' },
          // A removal: `path` is null and the name lives in previous_path.
          // The column must show the file, not a dash.
          { commit_id: 'c8', previous_commit_id: 'c7', change_type: 'removed', path: null, previous_path: 'gone.txt', affected_path: 'gone.txt', created_at: '2026-09-19T00:00:00Z' },
        ] });
      }
      if (url.pathname === '/v1/volumes/vol_lix/branches' && req.method === 'GET') {
        return json(200, { volume_id: 'vol_lix', branches: [
          { branch_id: 'br_1', name: 'main', commit_id: 'c9', working_base_commit_id: 'c4', hidden: false, active: true },
        ] });
      }
      if (url.pathname === '/v1/volumes/vol_lix/branches') return json(200, { branch_id: 'br_2' });
      if (url.pathname === '/v1/volumes/vol_lix/branches/br_2/merge') {
        return json(409, {
          error: 'branch merge is not supported', code: 'lix_unsupported_operation',
          operation: 'merge_branch', reason: 'Lix 0.17.1 exposes no three-way merge primitive',
        });
      }
      if (url.pathname === '/v1/volumes/vol_lix/restore') return json(200, { commit_id: 'c4', restored_files: 3 });
      return json(404, { error: 'no such route', code: 'not_found' });
    },
  });
  apiUrl = `http://127.0.0.1:${server.port}`;
});
afterAll(() => server?.stop(true));

async function pt(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn([process.execPath, MAIN, ...args, '--api-url', apiUrl], {
    stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1' },
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
  ]);
  return { code, out, err };
}

describe('pt volume sync|history|branches|restore (EXPERIMENTAL lix driver)', () => {
  test('sync status renders the cursors and the proven/unproven counters', async () => {
    const r = await pt(['volume', 'sync', 'status', 'vol_lix']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('partial_replica');
    expect(r.out).toContain('unproven_commits');
    expect(r.out).toContain('3');
  });

  test('a proven barrier exits 0 and prints the proof', async () => {
    const r = await pt(['volume', 'sync', 'barrier', 'vol_lix', '--commit-id', 'c9', '--timeout-ms', '30000', '-o', 'json']);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ proven: true, commit_id: 'c9' });
    expect(r.err).toContain('proven on the remote');
    expect(seen.find((c) => c.path === '/v1/volumes/vol_lix/sync/barrier')?.body).toEqual({ commit_id: 'c9', timeout_ms: 30000 });
  });

  test('a 504 unproven barrier exits non-zero and says UNPROVEN, printing no proof', async () => {
    const r = await pt(['volume', 'sync', 'barrier', 'vol_unproven']);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('UNPROVEN');
    expect(r.err).toContain('not observable on the server');
    expect(r.err).toContain('c9');
    expect(r.out).toBe('');
  });

  test('a 200 barrier body without proven:true is still a non-zero UNPROVEN exit', async () => {
    const r = await pt(['volume', 'sync', 'barrier', 'vol_silent']);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('UNPROVEN');
    expect(r.out).toBe('');
  });

  test('a rejected --timeout-ms never reaches the wire', async () => {
    const before = seen.length;
    const r = await pt(['volume', 'sync', 'barrier', 'vol_lix', '--timeout-ms', '0']);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('--timeout-ms must be an integer');
    expect(seen.length).toBe(before);
  });

  test('history and branches render as tables', async () => {
    // The projection is snake_case, like every other volume API.
    const h = await pt(['volume', 'history', 'vol_lix', '--limit', '10', '--path', 'a.txt']);
    expect(h.code).toBe(0);
    expect(h.out).toContain('COMMIT');
    expect(h.out).toContain('c9');
    expect(h.out).toContain('modified');
    expect(h.out).toContain('41');
    expect(h.out).toContain('yes');          // is_checkpoint
    // The removal names the file it removed rather than rendering a dash.
    expect(h.out).toContain('removed');
    expect(h.out).toContain('gone.txt');
    const b = await pt(['volume', 'branches', 'list', 'vol_lix']);
    expect(b.code).toBe(0);
    expect(b.out).toContain('HEAD');
    expect(b.out).toContain('br_1');
    expect(b.out).toContain('main');
    expect(b.out).toContain('c9');
  });

  test('branch create and restore send the documented bodies', async () => {
    const c = await pt(['volume', 'branches', 'create', 'vol_lix', 'feature', '--from', 'c4']);
    expect(c.code).toBe(0);
    expect(seen.find((s) => s.method === 'POST' && s.path === '/v1/volumes/vol_lix/branches')?.body)
      .toEqual({ name: 'feature', from: 'c4' });
    const r = await pt(['volume', 'restore', 'vol_lix', 'c4']);
    expect(r.code).toBe(0);
    expect(seen.find((s) => s.path === '/v1/volumes/vol_lix/restore')?.body).toEqual({ commit_id: 'c4' });
  });

  test('a refused unsupported operation exits non-zero with its code', async () => {
    const r = await pt(['volume', 'branches', 'merge', 'vol_lix', 'br_2', '--source', 'br_1']);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('lix_unsupported_operation');
    expect(r.err).toContain('not supported');
  });
});
