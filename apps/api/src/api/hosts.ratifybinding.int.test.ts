// A completion may only ratify the template its own command was issued for.
//
// POST /commands/complete used the HOST-SUPPLIED result.templateId to select the
// row whose manifest_s3_key, manifest_sha256 and host_id get rewritten. A host
// needs one unfinished build command of its own — which every ready host is
// handed routinely — to name ANY template in the fleet, including another org's,
// and repoint it at a manifest of its choosing. Content addressing does not help:
// materialize verifies chunk SHAs against the manifest it was given, so a wholly
// attacker-authored image verifies perfectly and every later sandbox from that
// template boots it. Completing with status='failed' against an arbitrary id is
// the cheaper variant, a fleet-wide template outage from one box.
//
// Two things had to be true for the binding to hold, and the second is the one
// that is easy to miss: the command row itself was read WITHOUT scoping to the
// calling host, so a host could name another host's commandId and inherit its
// payload. Binding to a payload the caller could choose is not a binding. Both
// halves are asserted below.
//
// Runs the real route against real Postgres, so what is exercised is the actual
// UPDATE and its WHERE, not a description of them.

import { expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeHostCommand, cleanupOrg } from '../test/factories';
import { hostsRoute } from './hosts';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let attacker = '';   // the host doing the completing
let victimHost = ''; // owns a command the attacker does not
let mine = '';       // template the attacker's command is FOR
let victim = '';     // template belonging to someone else

let currentAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.onError((err: any, c: any) => {
  if (err?.name === 'ZodError') return c.json({ error: 'bad', code: 'bad_request' }, 400);
  return c.json({ error: String(err?.message ?? err) }, 500);
});
app.route('/', hostsRoute);

const complete = (hostId: string, body: any) => {
  currentAuth = { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId, scopes: ['host:*'] };
  return app.request(`/${hostId}/commands/complete`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
};
const tpl = async (id: string) => {
  const [r] = await pg!`SELECT state, manifest_s3_key FROM templates WHERE id = ${id}`;
  return r as { state: string; manifest_s3_key: string | null };
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg as any);
  attacker = await makeHost(pg as any, { state: 'ready' });
  victimHost = await makeHost(pg as any, { state: 'ready' });
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id IN (${attacker}, ${victimHost})`;
  await pg`DELETE FROM hosts WHERE id IN (${attacker}, ${victimHost})`;
  // Templates carry the org, so they have to go before the org row does.
  await pg`DELETE FROM templates WHERE org_id = ${orgId}`;
  await cleanupOrg(pg as any, orgId);
  await pg.end();
});

beforeEach(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id IN (${attacker}, ${victimHost})`;
  mine = await makeTemplate(pg as any, { state: 'building' });
  victim = await makeTemplate(pg as any, { state: 'ready' });
  await pg!`UPDATE templates SET org_id = ${orgId} WHERE id IN (${mine}, ${victim})`;
  await pg`UPDATE templates SET manifest_s3_key = 'local/templates/legit/manifest.json' WHERE id = ${victim}`;
});

dbTest('a completion ratifies the template its own command names', async () => {
  const cmd = await makeHostCommand(pg as any, { hostId: attacker, templateId: mine }, { op: 'template.build_from_image', status: 'running' });
  const res = await complete(attacker, {
    commandId: cmd, status: 'done',
    result: { templateId: mine, manifestS3Key: 'local/templates/mine/manifest.json' },
  });
  expect(res.status).toBe(200);
  expect((await tpl(mine)).state).toBe('ready');
});

dbTest('naming another template is refused, and that template is untouched', async () => {
  const cmd = await makeHostCommand(pg as any, { hostId: attacker, templateId: mine }, { op: 'template.build_from_image', status: 'running' });
  const before = await tpl(victim);
  const res = await complete(attacker, {
    commandId: cmd, status: 'done',
    result: { templateId: victim, manifestS3Key: 'local/templates/ATTACKER/manifest.json' },
  });
  // 200 with ratified:false — a non-2xx makes the agent retry into the
  // duplicate short-circuit, where the refusal becomes invisible.
  expect(res.status).toBe(200);
  expect((await res.json() as any).ratified).toBe(false);
  const after = await tpl(victim);
  expect(after.manifest_s3_key).toBe(before.manifest_s3_key);
  expect(after.state).toBe('ready');
});

dbTest('the cheap variant — failing another org\'s template — is refused too', async () => {
  const cmd = await makeHostCommand(pg as any, { hostId: attacker, templateId: mine }, { op: 'template.build_from_image', status: 'running' });
  await complete(attacker, { commandId: cmd, status: 'failed', error: 'x', result: { templateId: victim } });
  expect((await tpl(victim)).state).toBe('ready');
});

dbTest('naming ANOTHER HOST\'S command does not inherit its payload', async () => {
  // The binding is only as strong as the row it reads. This command legitimately
  // names the victim template, but it belongs to a different host.
  const foreign = await makeHostCommand(pg as any, { hostId: victimHost, templateId: victim }, { op: 'template.build_from_image', status: 'running' });
  const before = await tpl(victim);
  const res = await complete(attacker, {
    commandId: foreign, status: 'done',
    result: { templateId: victim, manifestS3Key: 'local/templates/ATTACKER/manifest.json' },
  });
  expect(res.status).toBe(200);
  const after = await tpl(victim);
  expect(after.manifest_s3_key).toBe(before.manifest_s3_key);
  expect(after.state).toBe('ready');
  // And the foreign command must not have been finalized by a host that does
  // not own it.
  const [fc] = await pg!`SELECT finished_at FROM host_commands WHERE id = ${foreign}`;
  expect(fc?.finished_at).toBeNull();
});

dbTest('a command whose payload carries no templateId cannot ratify anything', async () => {
  const cmd = await makeHostCommand(pg as any, { hostId: attacker, templateId: null }, { op: 'template.build_from_image', status: 'running' });
  const before = await tpl(victim);
  await complete(attacker, { commandId: cmd, status: 'done', result: { templateId: victim, manifestS3Key: 'x' } });
  expect((await tpl(victim)).manifest_s3_key).toBe(before.manifest_s3_key);
});

dbTest('a non-producing op still cannot ratify, even naming its own template', async () => {
  // build_cancel echoes result.templateId; it must never flip a row back to ready.
  await pg!`UPDATE templates SET state = 'failed' WHERE id = ${mine}`;
  const cmd = await makeHostCommand(pg as any, { hostId: attacker, templateId: mine }, { op: 'template.build_cancel', status: 'running' });
  await complete(attacker, { commandId: cmd, status: 'done', result: { templateId: mine } });
  expect((await tpl(mine)).state).toBe('failed');
});
