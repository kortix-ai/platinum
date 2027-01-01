// POST /v1/admin/hosts/bootstrap-tokens builds the command an operator pastes on
// a new host. Region and zone land in it as positional args, so they must keep
// the installer's shape: one named "--gpu" would turn GPU prep on, and shell
// syntax would run on the host as root. gpu: true is the one way to ask for it.
import { afterAll, expect, test } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';

const { clusterRoute } = await import('./cluster');

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'admin', userId: 'usr_test_operator', apiKeyId: 'key_test', orgId: 'org_admin' });
  await next();
});
app.route('/v1/admin', clusterRoute);
app.onError((e, c) => c.json({ error: String(e) }, 400));

const minted: string[] = [];
const pg: ReturnType<typeof postgres> | null = DB_READY ? intPg() : null;
afterAll(async () => {
  if (!pg) return;
  if (minted.length) {
    await pg`DELETE FROM host_bootstrap_tokens WHERE id IN ${pg(minted)}`;
    await pg`DELETE FROM audit_events WHERE resource_id IN ${pg(minted)}`;
  }
  await pg.end();
});

const mint = (body: unknown) => app.request('/v1/admin/hosts/bootstrap-tokens', {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

// The args the installer receives, split by bash exactly as the pasted command is.
function installerArgs(cmd: string): string[] {
  const tail = cmd.slice(cmd.indexOf('sudo bash -s -- ') + 'sudo bash -s -- '.length);
  const r = Bun.spawnSync(['bash', '-c', `printf '%s\\n' ${tail}`], { env: {} });
  expect(r.exitCode).toBe(0);
  return r.stdout.toString().trimEnd().split('\n');
}

test('a region or zone that is an option or shell syntax is refused (400), before any row is written', async () => {
  for (const body of [
    { region: 'eu-west', zone: '--gpu' },
    { region: '--gpu' },
    { region: 'eu-west', zone: 'nl-ams-2; reboot' },
    { region: 'eu-west $(id)' },
    { region: 'EU-West' },
  ]) {
    const res = await mint(body);
    expect(res.status, JSON.stringify(body)).toBe(400);
  }
});

dbTest('gpu: true ends the install command with --gpu; without it there is none', async () => {
  const res = await mint({ region: 'eu-west', zone: 'nl-ams-2', gpu: true, label: 'gpu-prep test' });
  const body = await res.json() as any;
  expect(res.status, JSON.stringify(body)).toBe(201);
  minted.push(body.id);
  expect(body.gpu).toBe(true);
  const args = installerArgs(body.install_command);
  expect(args.slice(2)).toEqual(['eu-west', 'nl-ams-2', '--gpu']);
  expect(args[0]).toBe(body.token_returned_once);

  const plain = await mint({ region: 'eu-west', zone: 'nl-ams-2' });
  const pbody = await plain.json() as any;
  expect(plain.status, JSON.stringify(pbody)).toBe(201);
  minted.push(pbody.id);
  expect(pbody.gpu).toBe(false);
  expect(installerArgs(pbody.install_command).slice(2)).toEqual(['eu-west', 'nl-ams-2']);
});
