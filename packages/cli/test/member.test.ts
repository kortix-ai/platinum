// `pt member` against a stand-in API: what it asks for, and what it prints.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const DAY = 86_400_000;
const at = (days: number) => new Date(Date.now() + days * DAY).toISOString();

const MEMBERS = [
  { userId: 'usrOwner1', role: 'owner', createdAt: '2026-08-01T00:00:00.000Z', user: { id: 'usrOwner1', email: 'dana@example.com', name: 'Dana', image: null } },
  { userId: 'usrMember2', role: 'member', createdAt: '2026-09-02T00:00:00.000Z', user: { id: 'usrMember2', email: 'Sam@example.com', name: 'S\u001b[31mam', image: null } },
];
const invite = (id: string, email: string, status: string, days: number, role = 'member') =>
  ({ id, organizationId: 'org_1', email, role, status, expiresAt: at(days), inviterId: 'usrOwner1', createdAt: at(days - 7) });
const INVITES = [
  invite('inv_live', 'new@example.com', 'pending', 5, 'admin'),
  invite('inv_done', 'sam@example.com', 'accepted', 2),
  invite('inv_old', 'late@example.com', 'pending', -3),
];

let server: ReturnType<typeof Bun.serve>;
let seen: Array<{ method: string; path: string; body: any }> = [];
/** An answer to give in place of the usual one, by `METHOD path`. */
let answers: Record<string, () => Response> = {};

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const { pathname: path } = new URL(req.url);
      if (!path.startsWith('/v1/')) return new Response(null, { status: 404 });   // a port forwarder's probe, not the CLI
      seen.push({ method: req.method, path, body: await req.json().catch(() => null) });
      const answer = answers[`${req.method} ${path}`];
      if (answer) return answer();
      if (req.method === 'GET' && path === '/v1/auth/orgs/members') return Response.json(MEMBERS);
      if (req.method === 'GET' && path === '/v1/auth/orgs/invites') return Response.json(INVITES);
      return Response.json({ error: 'no such route', code: 'not_found' }, { status: 404 });
    },
  });
});
afterAll(() => server?.stop(true));
beforeEach(() => { seen = []; answers = {}; });

async function pt(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn([process.execPath, MAIN, 'member', ...args], {
    stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', PLATINUM_API_URL: `http://127.0.0.1:${server.port}`, PLATINUM_OUTPUT: 'table', NO_COLOR: '1' },
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out, err };
}

describe('pt member list', () => {
  test('a row per member, with text another member chose made safe for a terminal', async () => {
    const r = await pt('list');
    expect(r.code).toBe(0);
    const [head, owner, member] = r.out.trimEnd().split('\n').map((l) => l.trim().split(/ {2,}/));
    expect(head).toEqual(['EMAIL', 'NAME', 'ROLE', 'JOINED', 'USER ID']);
    expect(owner).toEqual(['dana@example.com', 'Dana', 'owner', '2026-08-01', 'usrOwner1']);
    expect(member).toEqual(['Sam@example.com', 'S?[31mam', 'member', '2026-09-02', 'usrMember2']);
  });

  test('-o json is what the API answered', async () => {
    const r = await pt('ls', '-o', 'json');
    expect(JSON.parse(r.out)).toEqual(MEMBERS);
  });
});

describe('pt member invites list', () => {
  test('a pending invitation past its end is shown as expired', async () => {
    const r = await pt('invites', 'list');
    expect(r.code).toBe(0);
    const rows = r.out.trimEnd().split('\n').slice(1).map((l) => l.split(/ {2,}/).slice(0, 3));
    expect(rows).toEqual([
      ['new@example.com', 'admin', 'pending'],
      ['sam@example.com', 'member', 'accepted'],
      ['late@example.com', 'member', 'expired'],
    ]);
  });

  test('no format prints an id: it is the code that accepts the invitation', async () => {
    for (const format of ['table', 'json', 'yaml']) {
      const r = await pt('invites', 'ls', '-o', format);
      expect(r.code, format).toBe(0);
      expect(r.out, format).toContain('new@example.com');
      expect(r.out, format).not.toContain('inv_');
    }
  });

  test("the API's refusal is shown with its code", async () => {
    answers['GET /v1/auth/orgs/invites'] = () => Response.json({ error: 'owner/admin only', code: 'forbidden' }, { status: 403 });
    const r = await pt('invites', 'list');
    expect(r.code).toBe(1);
    expect(r.err).toContain('(403) owner/admin only [forbidden]');
  });
});

test('a line it cannot read exactly is refused before any request', async () => {
  for (const args of [['list', '--al'], ['list', '-json'], ['list', 'extra'], ['list', '-o', 'xml'], ['invites', '-q', 'list'], ['invites', 'list', '--no-input=maybe']]) {
    const r = await pt(...args);
    expect(r.code, args.join(' ')).toBe(1);
    expect(r.err, args.join(' ')).toContain('✗');
  }
  expect(seen).toEqual([]);
});

test('-o json and yaml keep the status the API gave an invitation past its end', async () => {
  const r = await pt('invites', 'list', '-o', 'json');
  expect(JSON.parse(r.out).find((i: any) => i.email === 'late@example.com').status).toBe('pending');
  const yaml = await pt('invites', 'list', '-o', 'yaml');
  expect((Bun.YAML.parse(yaml.out) as any[]).map((i) => [i.email, i.status])).toEqual(INVITES.map((i) => [i.email, i.status]));
});
