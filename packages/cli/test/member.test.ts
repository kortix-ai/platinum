// `pt member` against a stand-in API: what it asks for, and what it prints.
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { join } from 'node:path';
import { makeClient } from '../src/client';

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
      if (req.method === 'PATCH' || req.method === 'DELETE') return Response.json({ ok: true });
      return Response.json({ error: 'no such route', code: 'not_found' }, { status: 404 });
    },
  });
});
afterAll(() => server?.stop(true));
beforeEach(() => { seen = []; answers = {}; });

const env = () => ({ ...process.env, PLATINUM_API_KEY: 'pt_live_test', PLATINUM_API_URL: `http://127.0.0.1:${server.port}`, PLATINUM_OUTPUT: 'table', NO_COLOR: '1' });
async function pt(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn([process.execPath, MAIN, 'member', ...args], {
    stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
    env: env(),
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

const writes = () => seen.filter((r) => r.method !== 'GET').map((r) => `${r.method} ${r.path}${r.body ? ` ${JSON.stringify(r.body)}` : ''}`);
const INVITE = 'POST /v1/auth/orgs/members/invite';
const LINK = 'https://web.test/dashboard?invite=inv_new';
const invited = (over: object = {}) => () => Response.json({ id: 'inv_new', email: 'kim@example.com', role: 'member', expiresAt: '2027-01-02T00:00:00.000Z', acceptUrl: LINK, emailed: true, emailSkipped: false, ...over });

describe('pt member invite', () => {
  test('sends the address and the role, and does not print the link an email carried', async () => {
    answers[INVITE] = invited();
    const r = await pt('invite', 'kim@example.com');
    expect(r.code).toBe(0);
    expect(writes()).toEqual([`${INVITE} {"email":"kim@example.com","role":"member"}`]);
    expect(r.err).toContain('invited kim@example.com as member, until 2027-01-02');
    const json = await pt('invite', 'kim@example.com', '-o', 'json');
    expect(JSON.parse(json.out)).toEqual({ email: 'kim@example.com', role: 'member', expiresAt: '2027-01-02T00:00:00.000Z', emailed: true, emailSkipped: false });
    expect(r.out + r.err + json.err).not.toContain('inv_new');
  });

  test('prints the link when no email was sent', async () => {
    answers[INVITE] = invited({ role: 'admin', emailed: false, emailSkipped: true });
    const r = await pt('invite', 'kim@example.com', '--role', 'admin');
    expect(r.code).toBe(0);
    expect(r.out).toBe(`${LINK}\n`);
    expect(JSON.parse((await pt('invite', 'kim@example.com', '--role', 'admin', '-o', 'json')).out).acceptUrl).toBe(LINK);
  });

  test('an address that already has one gets no second link, in any format', async () => {
    answers[INVITE] = invited({ emailed: false, deduped: true });
    for (const args of [[], ['-q'], ['-o', 'json'], ['-o', 'yaml'], ['--debug']]) {
      const r = await pt('invite', 'kim@example.com', ...args);
      expect(r.code, args.join(' ')).toBe(0);
      expect(r.out + r.err, args.join(' ')).not.toContain('inv_new');
    }
  });

  test('fails when the address keeps an earlier invitation with another role', async () => {
    answers[INVITE] = invited({ emailed: false, deduped: true });
    const r = await pt('invite', 'kim@example.com', '--role', 'admin');
    expect(r.code).toBe(1);
    expect(r.err).toContain('already has an invitation as member, and it was not changed');
    expect(r.out).toBe('');
  });

  test('a cap is answered at once, with its code', async () => {
    answers[INVITE] = () => Response.json({ error: 'too many invitations sent, try again later', code: 'invite_rate_limited' }, { status: 429, headers: { 'retry-after': '3600' } });
    const r = await pt('invite', 'kim@example.com');
    expect(r.code).toBe(1);
    expect(r.err).toContain('(429) too many invitations sent, try again later [invite_rate_limited]');
    expect(writes()).toHaveLength(1);
  });
});

describe('pt member role and rm', () => {
  test('a member is named by email in any case, or by user id', async () => {
    expect((await pt('role', 'SAM@example.com', 'admin')).code).toBe(0);
    expect((await pt('role', 'usrMember2', 'owner', '--yes')).code).toBe(0);
    expect((await pt('rm', 'sam@example.com', '--yes')).code).toBe(0);
    const json = await pt('rm', 'usrMember2', '-y', '-o', 'json');
    expect(JSON.parse(json.out)).toEqual({ ok: true });
    expect(writes()).toEqual([
      'PATCH /v1/auth/orgs/members/usrMember2 {"role":"admin"}',
      'PATCH /v1/auth/orgs/members/usrMember2 {"role":"owner"}',
      'DELETE /v1/auth/orgs/members/usrMember2',
      'DELETE /v1/auth/orgs/members/usrMember2',
    ]);
    expect(seen.filter((r) => r.method === 'GET')).toHaveLength(2);   // only an email is looked up
  });

  test('an email that is not a member, and an id that is not one word, change nothing', async () => {
    const r = await pt('rm', 'nobody@example.com', '--yes');
    expect(r.code).toBe(1);
    expect(r.err).toContain('nobody@example.com is not a member');
    expect((await pt('rm', '../api-keys/key_1', '--yes')).code).toBe(1);
    expect(writes()).toEqual([]);
  });

  test('an email two accounts have, in different case, changes neither', async () => {
    const twin = { ...MEMBERS[1]!, userId: 'usrTwin3', user: { ...MEMBERS[1]!.user, id: 'usrTwin3', email: 'sam@example.com' } };
    answers['GET /v1/auth/orgs/members'] = () => Response.json([...MEMBERS, twin]);
    for (const args of [['role', 'sam@example.com', 'owner'], ['rm', 'Sam@example.com', '--yes']]) {
      const r = await pt(...args);
      expect(r.code, args[0]).toBe(1);
      expect(r.err, args[0]).toContain('use a user id: usrMember2, usrTwin3');
    }
    expect(writes()).toEqual([]);
  });

  test('a line it cannot read exactly writes nothing', async () => {
    for (const args of [
      ['rm', 'usrMember2', '-dry-run'], ['rm', 'usrMember2', '--dry-run'], ['rm', 'usrMember2', '--yes=no'], ['rm', 'usrMember2', '--yes', '--dry-run'], ['rm', 'usrMember2', 'usrOwner1', '--yes'],
      ['invites', 'revoke', 'new@example.com', '-dry-run'], ['invites', 'revoke', 'new@example.com', '--yes=no'], ['invites', 'revoke', 'new@example.com', 'late@example.com', '--yes'],
      ['role', 'usrMember2', 'owner', '--dry-run'], ['role', 'usrMember2', 'owner', '-dry-run'], ['role', 'usrMember2', 'owner', 'admin'], ['role', 'usrMember2'],
      ['invite', 'kim@example.com', '--dry-run'], ['invite', 'kim@example.com', '--rol', 'admin'], ['invite', 'kim@example.com', '--role'], ['invite', 'kim@example.com', 'lee@example.com'],
    ]) {
      const r = await pt(...args);
      expect(r.code, args.join(' ')).toBe(1);
    }
    expect(seen).toEqual([]);
  });

  test('without a terminal, a removal and a new owner need --yes', async () => {
    for (const args of [['rm', 'sam@example.com'], ['rm', 'usrMember2', '--no-input'], ['invites', 'revoke', 'new@example.com'], ['role', 'usrMember2', 'owner'], ['role', 'sam@example.com', 'owner', '--no-input']]) {
      const r = await pt(...args);
      expect(r.code, args.join(' ')).toBe(1);
      expect(r.err, args.join(' ')).toContain('pass --yes');
    }
    expect(writes()).toEqual([]);
  });

  test("the API's refusal is shown with its code", async () => {
    answers['DELETE /v1/auth/orgs/members/usrOwner1'] = () => Response.json({ error: 'only an owner can remove an admin', code: 'owner_required' }, { status: 403 });
    const r = await pt('rm', 'dana@example.com', '--yes');
    expect(r.code).toBe(1);
    expect(r.err).toContain('(403) only an owner can remove an admin [owner_required]');
  });
});

describe('pt member invites revoke', () => {
  test('by email: its pending invitation, never one that was accepted', async () => {
    const r = await pt('invites', 'revoke', 'New@example.com', '--yes');
    expect(r.code).toBe(0);
    expect(r.out + r.err).not.toContain('inv_live');
    const none = await pt('invites', 'revoke', 'sam@example.com', '--yes');
    expect(none.code).toBe(1);
    expect(none.err).toContain('has no pending invitation');
    expect(writes()).toEqual(['DELETE /v1/auth/orgs/invites/inv_live']);
  });

  test('an id is refused and not repeated: it is the code that accepts the invitation', async () => {
    const r = await pt('invites', 'revoke', 'inv_live', '--yes', '--debug');
    expect(r.code).toBe(1);
    expect(r.err).toContain('by its email address');
    expect(r.out + r.err).not.toContain('inv_live');
    expect(seen).toEqual([]);
  });

  test('only a live one, not one past its end', async () => {
    const more = [invite('inv_old2', 'new@example.com', 'pending', -3), invite('inv_done2', 'new@example.com', 'accepted', 3)];
    answers['GET /v1/auth/orgs/invites'] = () => Response.json([...INVITES, ...more]);
    const r = await pt('invites', 'revoke', 'new@example.com', '--yes', '-o', 'json');
    expect(JSON.parse(r.out)).toEqual({ ok: true, revoked: 1, alreadyGone: 0, failed: [] });
    expect((await pt('invites', 'revoke', 'late@example.com', '--yes')).code).toBe(1);
    expect(writes()).toEqual(['DELETE /v1/auth/orgs/invites/inv_live']);
  });

  describe('an address with several', () => {
    const second = invite('inv_live2', 'New@example.com', 'pending', 4), third = invite('inv_live3', 'new@example.com', 'pending', 3);
    beforeEach(() => { answers['GET /v1/auth/orgs/invites'] = () => Response.json([...INVITES, second, third]); });
    const gone = () => Response.json({ error: 'invite already accepted', code: 'invite_not_pending' }, { status: 409 });
    const all = ['inv_live', 'inv_live2', 'inv_live3'].map((id) => `DELETE /v1/auth/orgs/invites/${id}`);

    test('revokes them all, and says how many', async () => {
      const r = await pt('invites', 'revoke', 'new@example.com', '--yes');
      expect(r.code).toBe(0);
      expect(r.err).toContain('revoked 3 pending invitations of new@example.com');
      expect(writes()).toEqual(all);
    });

    test('goes on after one that is no longer pending, reports both counts, and exits 1', async () => {
      answers[all[1]!] = gone;
      const r = await pt('invites', 'revoke', 'new@example.com', '--yes');
      expect(r.code).toBe(1);
      expect(r.err).toContain('revoked 2 of 3 pending invitations of new@example.com; not revoked: member: (409) invite already accepted [invite_not_pending]');
      expect(writes()).toEqual(all);
      const json = await pt('invites', 'revoke', 'new@example.com', '--yes', '-o', 'json');
      expect(json.code).toBe(1);
      expect(JSON.parse(json.out)).toEqual({ ok: false, revoked: 2, alreadyGone: 0, failed: [{ role: 'member', error: '(409) invite already accepted [invite_not_pending]' }] });
      expect(r.out + r.err + json.out + json.err).not.toContain('inv_');
    });

    test('one that is no longer there is already gone, not a failure; any other 404 is one', async () => {
      answers[all[0]!] = () => Response.json({ error: 'invite not found', code: 'invite_not_found' }, { status: 404 });
      const r = await pt('invites', 'revoke', 'new@example.com', '--yes');
      expect(r.code).toBe(0);
      expect(r.err).toContain('revoked 2 of 3 pending invitations of new@example.com, 1 already gone');
      const json = await pt('invites', 'revoke', 'new@example.com', '--yes', '-o', 'json');
      expect(json.code).toBe(0);
      expect(JSON.parse(json.out)).toEqual({ ok: true, revoked: 2, alreadyGone: 1, failed: [] });
      answers[all[1]!] = gone;
      answers[all[2]!] = () => Response.json({ error: 'no such route', code: 'not_found' }, { status: 404 });
      const mixed = await pt('invites', 'revoke', 'new@example.com', '--yes');
      expect(mixed.code).toBe(1);
      expect(mixed.err).toContain('revoked 0 of 3 pending invitations of new@example.com, 1 already gone; not revoked: member: (409) invite already accepted [invite_not_pending]; member: (404) no such route [not_found]');
    });

    test("an id in a refusal's text or code is not shown", async () => {
      answers[all[0]!] = () => Response.json({ error: 'cannot remove inv_live or inv_live2', code: 'locked_inv_live' }, { status: 423 });
      for (const format of ['table', 'json', 'yaml']) {
        const r = await pt('invites', 'revoke', 'new@example.com', '--yes', '-o', format);
        expect(r.code, format).toBe(1);
        expect(r.err, format).toContain('(423) cannot remove [redacted] or [redacted]');
        expect(r.out + r.err, format).not.toContain('inv_live');
      }
    });

    test('asks once on a terminal, with how many and the role of each', async () => {
      let shown = '', answered = false;
      const proc = Bun.spawn([process.execPath, MAIN, 'member', 'invites', 'revoke', 'new@example.com'], {
        env: { ...env(), TERM: 'xterm' },
        terminal: {
          cols: 200, rows: 24,
          data(t: any, bytes: Uint8Array) {
            shown += Buffer.from(bytes).toString();
            if (!answered && shown.includes('[y/N]')) { answered = true; t.write('n\r'); }
          },
        },
      } as any);
      expect(await proc.exited).toBe(1);
      expect(shown).toContain('revoke 3 pending invitations of new@example.com (admin, member, member)?');
      expect(writes()).toEqual([]);
    });
  });

  test('--debug, and a refusal that repeats the path, do not show the id', async () => {
    const path = '/v1/auth/orgs/invites/inv_live';
    const ok = await pt('invites', 'revoke', 'new@example.com', '--yes', '--debug');
    expect(ok.code).toBe(0);
    expect(ok.err).toContain('/v1/auth/orgs/invites/[redacted]');
    answers[`DELETE ${path}`] = () => Response.json({ error: `this API key cannot access ${path}`, code: 'insufficient_scope' }, { status: 403 });
    const refused = await pt('invites', 'revoke', 'new@example.com', '--yes', '--debug');
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('cannot access /v1/auth/orgs/invites/[redacted] [insufficient_scope]');
    expect(ok.out + ok.err + refused.out + refused.err).not.toContain('inv_live');
  });
});

describe("an invitation's id in what the client prints", () => {
  const ID = 'a';   // as short as can be: only the path segment may change
  async function calls(base: string, path: string, answer: Response, body?: unknown) {
    let err = '';
    const write = spyOn(process.stderr, 'write').mockImplementation(((s: string) => { err += s; return true; }) as any);
    try {
      const client = makeClient({ apiUrl: base, token: 'pt_live_test', debug: true, fetch: (async () => answer) as any });
      const message = await client.request(body ? 'POST' : 'DELETE', path, { body }).then(() => '', (e) => String(e.message));
      return { message, log: err };
    } finally { write.mockRestore(); }
  }

  test('is hidden behind any API base, and nothing else is', async () => {
    for (const base of ['https://api.test', 'https://api.test/gateway', 'https://api.test/v1/auth/x/']) {
      const path = `/v1/auth/orgs/invites/${ID}`, full = new URL(base).pathname.replace(/\/$/, '') + path;
      const r = await calls(base, path, Response.json({ error: `a key cannot access ${full}, nor ${path}/decline` }, { status: 403 }));
      const hidden = '/v1/auth/orgs/invites/[redacted]';
      expect(r.message).toBe(`a key cannot access ${full.slice(0, -path.length)}${hidden}, nor ${hidden}/decline`);
      expect(r.log).toContain(`DELETE ${base.replace(/\/$/, '')}${hidden}  auth=`);
    }
  });

  test('is hidden on the shorter route that is redirected to that one', async () => {
    const r = await calls('https://api.test/gateway', '/v1/orgs/invites/inv_live', Response.json({ error: 'no DELETE /gateway/v1/orgs/invites/inv_live, nor /v1/auth/orgs/invites/inv_live' }, { status: 404 }));
    expect(r.message).toBe('no DELETE /gateway/v1/orgs/invites/[redacted], nor /v1/auth/orgs/invites/[redacted]');
    expect(r.log).toContain('DELETE https://api.test/gateway/v1/orgs/invites/[redacted]  auth=');
    const accept = await calls('https://api.test', '/v1/orgs/invites/accept', Response.json({}), { code: 'inv_live' });
    expect(accept.log).toContain('/v1/orgs/invites/accept  auth=');
    expect(accept.log).toContain('body={"code":"[redacted]"}');
  });

  test('is hidden in a URL-encoded path, and in the status text', async () => {
    const path = '/v1/auth/orgs/invites/inv_live', url = `https://api.test${path}?x=1`;
    for (const said of [encodeURIComponent(url), encodeURIComponent(encodeURIComponent(url)), encodeURIComponent(url).toLowerCase(), url.replace('auth', '%61uth')]) {
      const r = await calls('https://api.test', path, Response.json({ error: `cannot reach ${said} now` }, { status: 502 }));
      expect(r.message, said).toBe(`cannot reach ${said.replace('inv_live', '[redacted]')} now`);
      const text = await calls('https://api.test', path, new Response('', { status: 502, statusText: `cannot reach ${said}` }));
      expect(text.message + text.log, said).not.toContain('inv_live');
      expect(text.log, said).toContain('← 502 cannot reach ');
    }
    const typed = await calls('https://api.test', '/v1/%61uth/orgs/invites/inv_live', Response.json({}));
    expect(typed.log).not.toContain('inv_live');
    const received = await calls('https://api.test', '/v1/auth/orgs/invites/received', Response.json({ error: `no ${encodeURIComponent('/v1/orgs/invites/received/count')}` }, { status: 404 }));
    expect(received.log + received.message).not.toContain('[redacted]');
  });

  test('is hidden in the body that accepts it, in that request only', async () => {
    for (const body of [{ code: 'inv_live', note: 'x' }, '{"code":"inv_live","note":"x"}']) {
      const r = await calls('https://api.test/gateway', '/v1/auth/orgs/invites/accept', Response.json({}), body);
      expect(r.log).toContain('/gateway/v1/auth/orgs/invites/accept  auth=');
      expect(r.log).toContain('body={"code":"[redacted]","note":"x"}');
    }
    for (const route of ['/v1/auth/orgs', '/v1/orgs']) for (const slash of ['/', '%2F', '%2f', '%252F', '%2F%2F']) {
      const r = await calls('https://api.test', `${route}/invites/accept${slash}`, Response.json({}), { code: 'inv_live' });
      expect(r.log, route + slash).toContain('body={"code":"[redacted]"}');
    }
    expect((await calls('https://api.test', '/v1/sandboxes/sbx_1/run-code', Response.json({}), { code: 'print(1)' })).log).toContain('"code":"print(1)"');
  });
});
