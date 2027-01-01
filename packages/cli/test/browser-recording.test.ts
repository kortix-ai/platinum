// Session recordings and the viewport in the CLI: `pt browser create --record --viewport WxH` send
// them, and `pt browser recording list|get|download|rm` read, fetch and delete a browser's MP4s.
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const BID = 'brw_01JQXY7Z8Q0000000000000001';
const RID = 'brec_01JQXY7Z8Q0000000000000002';
const MP4 = new Uint8Array([0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x35, 0, 0, 0, 1]);

let server: ReturnType<typeof Bun.serve>;
let apiUrl = '';
const seen: string[] = [];
const posted: any[] = [];
const REC = (url: string | null) => ({
  id: RID, browser_id: BID, status: 'ready', started_at: '2026-12-04T10:00:00.000Z', ended_at: '2026-12-04T10:01:30.000Z',
  end_reason: 'paused', duration_ms: 90_000, size_bytes: MP4.length, width: 1280, height: 720, content_type: 'video/mp4',
  expires_at: '2026-12-11T10:01:30.000Z', url, url_expires_at: url ? '2026-12-04T16:00:00.000Z' : null,
});

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      seen.push(`${req.method} ${u.pathname}${u.search}`);
      if (req.method === 'POST' && u.pathname === '/v1/browsers') {
        posted.push(await req.json());
        return Response.json({ id: BID, status: 'running', cdp_url: 'wss://3000-x.example/?t=tok' }, { status: 201 });
      }
      if (req.method === 'GET' && u.pathname === `/v1/browsers/${BID}/recordings`) return Response.json({ rows: [REC(null)], has_more: true });
      if (req.method === 'GET' && u.pathname === `/v1/browsers/${BID}/recordings/${RID}`) return Response.json(REC(`${apiUrl}/v1/browser-recordings/${RID}.mp4?t=rc1.x.y`));
      if (req.method === 'GET' && u.pathname === `/v1/browsers/${BID}/recordings/brec_none`) return Response.json(REC(null));
      if (req.method === 'GET' && u.pathname === `/v1/browser-recordings/${RID}.mp4`) {
        // The MP4 URL is its own credential: the CLI must not send its API key to it.
        if (req.headers.get('authorization')) return Response.json({ error: 'a key was sent' }, { status: 400 });
        return new Response(MP4, { headers: { 'content-type': 'video/mp4' } });
      }
      if (req.method === 'DELETE' && u.pathname === `/v1/browsers/${BID}/recordings/${RID}`) return Response.json({ id: RID, deleted: true });
      return Response.json({ error: 'no route' }, { status: 404 });
    },
  });
  apiUrl = `http://127.0.0.1:${server.port}`;
});
afterAll(() => server?.stop(true));

async function pt(args: string[], output = 'table'): Promise<{ out: string; err: string; code: number }> {
  const proc = Bun.spawn([process.execPath, MAIN, ...args, '--api-url', apiUrl], {
    stdin: new TextEncoder().encode(''), stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_OUTPUT: output },
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { out, err, code };
}

describe('pt browser recordings and viewport', () => {
  test('create --record --viewport send both; a malformed viewport never reaches the API', async () => {
    posted.length = 0;
    expect((await pt(['browser', 'create', '--record', '--viewport', '1280x720'])).code).toBe(0);
    expect(posted).toEqual([{ record: true, viewport: { width: 1280, height: 720 } }]);
    const bad = await pt(['browser', 'create', '--viewport', '1280by720']);
    expect(bad.code).not.toBe(0);
    expect(bad.err).toContain('WIDTHxHEIGHT');
    expect(posted.length).toBe(1);
  });

  test('recording list prints a table and the next page; get prints the MP4 URL alone on stdout', async () => {
    seen.length = 0;
    const l = await pt(['browser', 'recording', 'list', BID, '--limit', '1']);
    expect(l.code).toBe(0);
    expect(seen).toContain(`GET /v1/browsers/${BID}/recordings?limit=1`);
    expect(l.out).toContain(RID);
    expect(l.out).toContain('90.0');
    expect(l.err).toContain('--before 2026-12-04T10:00:00.000Z');
    const g = await pt(['browser', 'recording', 'get', BID, RID]);
    expect(g.code).toBe(0);
    expect(g.out.trim()).toBe(`${apiUrl}/v1/browser-recordings/${RID}.mp4?t=rc1.x.y`);
    expect(g.err).toContain('link expires');
    const none = await pt(['browser', 'recording', 'get', BID, 'brec_none']);
    expect(none.out).toBe('');
    expect(none.err).toContain('nothing of it is stored yet');
  });

  test('recording download writes the MP4 (0600) without sending the API key to its URL; rm deletes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pt-rec-cli-'));
    const out = join(dir, 'a.mp4');
    const d = await pt(['browser', 'recording', 'download', BID, RID, '--out', out]);
    expect(d.code).toBe(0);
    expect(new Uint8Array(readFileSync(out))).toEqual(MP4);
    expect(statSync(out).mode & 0o777).toBe(0o600);
    seen.length = 0;
    const r = await pt(['browser', 'recording', 'rm', BID, RID]);
    expect(r.code).toBe(0);
    expect(seen).toEqual([`DELETE /v1/browsers/${BID}/recordings/${RID}`]);
    expect((await pt(['browser', 'recording', 'rm', BID, '../x'])).code).not.toBe(0);
    rmSync(dir, { recursive: true, force: true });
  });
});
