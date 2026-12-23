// `pt member` end to end against a LOCAL control plane on a throwaway database: every write it has, seen from the API.
// Never point it at a deployed one: it makes accounts, and invites made-up addresses.
//
//   API=http://127.0.0.1:3111 DATABASE_URL=postgres://… bun verify/cli-member-e2e.ts packages/cli/dist/pt.js
//
// The control plane must run with no email provider configured, so no invitation is sent anywhere.
import { strict as assert } from 'node:assert';
import { SQL } from 'bun';

const API = process.env.API!, CLI = process.argv[2]!;
for (const u of [API, process.env.DATABASE_URL!]) assert.match(new URL(u).hostname, /^(127\.0\.0\.1|localhost)$/, 'local only');
const db = new SQL(process.env.DATABASE_URL!);
const run = Date.now().toString(36);

async function http(cred: Record<string, string>, method: string, path: string, body?: unknown) {
  const r = await fetch(API + path, { method, headers: { origin: API, 'content-type': 'application/json', ...cred }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) as any, cookie: r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ') };
}
async function person(name: string) {
  const email = `${name}-${run}@example.test`;
  const up = await http({}, 'POST', '/api/auth/sign-up/email', { email, name, password: `Pw-${crypto.randomUUID()}` });
  assert.equal(up.status, 200, `sign-up: ${JSON.stringify(up.body)}`);
  await db`UPDATE bauth_user SET email_verified = true WHERE email = ${email}`;
  return { email, id: up.body.user.id as string, session: { cookie: up.cookie } };
}
const mint = async (session: { cookie: string }) => {
  const k = await http(session, 'POST', '/v1/auth/api-keys', { name: 'cli-member-e2e', scopes: ['*'] });
  assert.ok(k.body?.token, `api key: ${k.status}`);
  return k.body.token as string;
};

const dana = await person('dana'), kim = await person('kim'), key = await mint(dana.session);
async function pt(want: number, ...args: string[]) {
  const p = Bun.spawn(['node', CLI, 'member', ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, PLATINUM_API_KEY: key, PLATINUM_API_URL: API, PLATINUM_OUTPUT: 'table', NO_COLOR: '1' } });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  assert.equal(code, want, `pt member ${args.join(' ')}: exit ${code}: ${err}`);
  return { out, err, json: () => JSON.parse(out) };
}
let n = 0;
const ok = (what: string) => console.log(`ok ${++n} ${what}`);
const roleOf = async (id: string) => (await http({ authorization: `Bearer ${key}` }, 'GET', '/v1/auth/orgs/members')).body.find((m: any) => m.userId === id)?.role;
const codeOf = (link: string) => new URL(link).searchParams.get('invite')!;
const accept = (code: string) => http(kim.session, 'POST', '/v1/auth/orgs/invites/accept', { code });

const first = (await pt(0, 'invite', kim.email, '-o', 'json')).json();
assert.deepEqual([first.email, first.role, first.emailed], [kim.email, 'member', false]);
const code1 = codeOf(first.acceptUrl);
ok('invite makes an invitation, and prints its link because no email was sent');

const again = await pt(0, 'invite', kim.email), other = await pt(1, 'invite', kim.email, '--role', 'admin');
assert.match(other.err, /already has an invitation as member/);
assert.ok(![again, other].some((r) => (r.out + r.err).includes(code1)));
ok('a second invite shows no link, and with another role it fails');

// Two invites at once can each make one: a copy of the row stands in for that.
const code2 = `${code1}2`;
await db`INSERT INTO bauth_invitation SELECT (jsonb_populate_record(i, jsonb_build_object('id', ${code2}::text))).* FROM bauth_invitation i WHERE id = ${code1}`;
const revoked = await pt(0, 'invites', 'revoke', kim.email.toUpperCase(), '--yes', '--debug');
assert.match(revoked.err, /revoked 2 pending invitations/);
assert.ok(!(revoked.out + revoked.err).includes(code1));
for (const code of [code1, code2]) assert.equal((await accept(code)).status, 404);
assert.deepEqual((await pt(0, 'invites', 'list', '-o', 'json')).json(), []);
ok('revoke takes back both invitations of the address: neither link lets anyone in, and no output has an id');

const link = (await pt(0, 'invite', kim.email, '--role', 'admin')).out.trim();
assert.equal((await accept(codeOf(link))).status, 200);
assert.equal(await roleOf(kim.id), 'admin');
assert.match((await pt(1, 'invites', 'revoke', kim.email, '--yes')).err, /no pending invitation/);
assert.equal((await pt(0, 'invites', 'list', '-o', 'json')).json()[0].status, 'accepted');
ok('the invited admin joins, and the accepted invitation cannot be revoked');

await pt(0, 'role', kim.email, 'member');
assert.equal(await roleOf(kim.id), 'member');
assert.match((await pt(1, 'role', kim.email, 'owner')).err, /pass --yes/);
assert.equal(await roleOf(kim.id), 'member');
await pt(0, 'role', kim.id, 'owner', '--yes');
assert.equal(await roleOf(kim.id), 'owner');
ok('role changes it, by email and by user id, and an owner only with --yes');

const kimKey = { authorization: `Bearer ${await mint(kim.session)}` };
assert.equal((await http(kimKey, 'GET', '/v1/auth/orgs/members')).status, 200);
for (const bad of [['-dry-run'], ['--yes=no'], []]) await pt(1, 'rm', kim.email, ...bad);
assert.equal(await roleOf(kim.id), 'owner');
await pt(0, 'rm', kim.email, '--yes');
assert.equal(await roleOf(kim.id), undefined);
assert.equal((await http(kimKey, 'GET', '/v1/auth/orgs/members')).status, 401);
assert.match((await pt(1, 'rm', dana.email, '--yes')).err, /can't remove the last owner/);
ok('rm removes only when told exactly to, the API key it had stops working, and the last owner stays');
console.log(`${n} of ${n} passed`);
process.exit(0);
