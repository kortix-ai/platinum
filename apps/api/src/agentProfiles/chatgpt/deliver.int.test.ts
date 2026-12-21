// The login files reach the guest once the sandbox is up, and OpenCode's file
// keeps the logins an image brought. The guest agent is stood in for; the
// sandbox row is real.
import { afterAll, beforeAll, expect, mock } from 'bun:test';

const guest = { files: new Map<string, string>(), modes: new Map<string, number>(), broken: false };
const real = { ...await import('../../invmAgent') };
mock.module('../../invmAgent', () => ({
  ...real,
  execInvm: async (_id: string, [, path]: string[]) => (guest.files.has(path!) ? { exit_code: 0, stdout: guest.files.get(path!) } : { exit_code: 1, stdout: '' }),
  writeFile: async (_id: string, path: string, body: Uint8Array, mode: number) => {
    if (guest.broken) throw new Error('guest is away');
    guest.files.set(path, new TextDecoder().decode(body)); guest.modes.set(path, mode);
  },
}));
const { DB_READY, dbTest, intPg } = await import('../../test/integration');
const { makeOrg, makeHost, makeTemplate, makeSandbox, cleanupOrg } = await import('../../test/factories');
const { deliverChatgptLogins } = await import('./deliver');

const pg = intPg();
let org = '', host = '', tpl = '', box = '';
const login = { kind: 'plan' as const, account: { accountId: 'acct-1', userId: 'user-1', plan: 'plus', email: 'dev@example.test' } };
const both = (['codex', 'opencode'] as const).map((agent) => ({ agent, env: 'CHATGPT_PLAN_TOKEN', login }));
const OC = '/root/.local/share/opencode/auth.json';

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg); host = await makeHost(pg, { state: 'ready' });
  tpl = await makeTemplate(pg, { state: 'ready', hostId: host });
  box = await makeSandbox(pg, { orgId: org, templateId: tpl, hostId: host }, { state: 'provisioning' });
});
afterAll(async () => {
  if (DB_READY) { await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${box}`; await pg`DELETE FROM sandboxes WHERE org_id = ${org}`; await pg`DELETE FROM templates WHERE id = ${tpl}`; await pg`DELETE FROM hosts WHERE id = ${host}`; await cleanupOrg(pg, org); }
  await pg.end();
});

dbTest('nothing is written before the sandbox runs; then both files are, for root only', async () => {
  guest.files.set(OC, JSON.stringify({ anthropic: { type: 'api', key: 'k' }, openai: { type: 'api', key: 'old' } }));
  const done = deliverChatgptLogins(box, both, { CHATGPT_PLAN_TOKEN: 'pt_secret_X' });
  await Bun.sleep(150);
  expect(guest.files.has('/root/.codex/auth.json')).toBe(false);
  await pg`UPDATE sandboxes SET state = 'running', internal_ip = '10.42.0.9' WHERE id = ${box}`;
  await done;
  expect(JSON.parse(guest.files.get('/root/.codex/auth.json')!).tokens.access_token).toBe('pt_secret_X');
  expect(guest.modes.get('/root/.codex/auth.json')).toBe(0o600);
  const oc = JSON.parse(guest.files.get(OC)!);
  expect(oc.anthropic).toEqual({ type: 'api', key: 'k' });
  expect(oc.openai).toMatchObject({ type: 'oauth', access: 'pt_secret_X' });
});

dbTest('a guest that cannot be written to does not fail the create, and a deleted sandbox ends the wait', async () => {
  guest.broken = true;
  await deliverChatgptLogins(box, both, { CHATGPT_PLAN_TOKEN: 'pt_secret_X' });
  await pg`UPDATE sandboxes SET state = 'provisioning', deleted_at = now() WHERE id = ${box}`;
  await deliverChatgptLogins(box, both, { CHATGPT_PLAN_TOKEN: 'pt_secret_X' });
});
