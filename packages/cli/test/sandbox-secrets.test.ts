// Offline tests for the sandbox half of org secrets: attaching one at CREATE,
// reading back what a box carries, and the alias vocabulary on `pt secret bind`.
//
// The properties pinned here are the ones a user would only discover in
// production if they broke:
//   1. `--secret` actually reaches the create body (a flag that parses but is
//      silently dropped produces a sandbox that cannot spend what it was
//      created with, which is exactly the failure attach-at-create exists to
//      kill),
//   2. `pt sandbox secrets` prints descriptors and never anything spendable,
//      even when the server hands one back, and
//   3. `--env-name` keeps working forever, `--alias` is the name now, and the
//      two disagreeing is a refusal rather than a silent precedence rule.
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { join } from 'node:path';
import { secretCommand, readBindAlias } from '../src/commands/secret';
import { CliError } from '../src/context';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');

const LEAK = 'sk_live_LEAKED_VALUE';
const POISON = {
  value: LEAK, secret_value: LEAK, plaintext: LEAK,
  placeholder: 'pt_secret_0123456789ABCDEFGHJKMNPQRS',
  value_enc: { v: 2, kid: 'k1', n: 'nonce', c: LEAK },
};
const SBX = 'sbx_01JQXY7Z8Q0000000000000000';

// The read model of GET /v1/sandboxes/:id/secrets. `arming` is deliberate: it
// is the state a caller must WAIT on rather than reconfigure, so it is the one
// worth rendering correctly.
const ATTACHED = {
  sandbox_id: SBX, epoch: 4, leased_epoch: 3, state: 'arming',
  implied_egress: { domains: ['api.stripe.com'], rules: { 'api.stripe.com': ['authorization'] }, proxy: true },
  secrets: [{
    binding_id: 'sb_01JQXY7Z8Q0000000000000000', secret_id: 'sec_01JQXY7Z8Q0000000000000000',
    secret_name: 'stripe', alias: 'stripe', env_name: 'stripe', hosts: ['api.stripe.com'],
    header: 'authorization', on_echo: 'block', gen: 3, state: 'arming', ...POISON,
  }],
  ...POISON,
};

const BINDING = {
  id: 'sb_01JQXY7Z8Q0000000000000000', sandbox_id: SBX, secret_id: 'sec_01JQXY7Z8Q0000000000000000',
  alias: 'stripe', env_name: 'stripe', header: 'authorization',
  created_at: '2026-07-29T00:00:00.000Z', revoked_at: null,
};

let server: ReturnType<typeof Bun.serve>;
let apiUrl = '';
/** Bodies the CLI actually sent, in order. The point of most of these tests. */
let posted: Array<{ path: string; body: any }> = [];

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const p = new URL(req.url).pathname;
      if (req.method === 'POST') {
        const body = await req.json().catch(() => ({}));
        posted.push({ path: p, body });
      }
      if (p === '/v1/sandboxes' && req.method === 'POST') {
        return Response.json({ id: SBX, name: null, state: 'running', host_id: 'host_1' }, { status: 201 });
      }
      if (p === `/v1/sandboxes/${SBX}/secrets`) return Response.json(ATTACHED);
      if (p === '/v1/secrets/bindings') return Response.json({ ...BINDING, ...POISON }, { status: 201 });
      if (p === '/v1/templates') return Response.json([{ id: 'tpl_1', name: 'pt-base', state: 'ready' }]);
      return Response.json({ error: 'no route', path: p }, { status: 404 });
    },
  });
  apiUrl = `http://127.0.0.1:${server.port}`;
});

afterAll(() => server?.stop(true));

async function pt(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn([process.execPath, MAIN, ...args, '--api-url', apiUrl], {
    stdin: new TextEncoder().encode(''),
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_OUTPUT: 'table' },
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
  ]);
  return { code, out, err };
}

const lastCreate = () => posted.filter((c) => c.path === '/v1/sandboxes').at(-1)!.body;

/** Assert the CLI succeeded, and say what it printed when it did not. A bare
 *  `expect(r.code).toBe(0)` reports "expected 0, received 1" and throws the
 *  reason away, which is the whole content of the failure. */
function expectOk(r: { code: number; out: string; err: string }): void {
  if (r.code !== 0) {
    throw new Error(`pt exited ${r.code}\n--- stderr ---\n${r.err}\n--- stdout ---\n${r.out}`);
  }
}

describe('pt sandbox create --secret', () => {
  test('a repeated flag reaches the create body as a list', async () => {
    posted = [];
    const r = await pt(['sandbox', 'create', '-t', 'pt-base', '--no-wait',
      '--secret', 'stripe-live', '--secret', 'openai']);
    expectOk(r);
    expect(lastCreate().secrets).toEqual(['stripe-live', 'openai']);
  });

  test('one flag, and the comma spelling, both work', async () => {
    posted = [];
    expectOk(await pt(['sandbox', 'create', '-t', 'pt-base', '--no-wait', '--secret', 'stripe-live']));
    expect(lastCreate().secrets).toEqual(['stripe-live']);

    posted = [];
    expectOk(await pt(['sandbox', 'create', '-t', 'pt-base', '--no-wait', '--secret', 'stripe-live,openai']));
    expect(lastCreate().secrets).toEqual(['stripe-live', 'openai']);
  });

  // `name=ENV` is the placeholder-mode form: the secret, and the env var the
  // guest reads its placeholder from. A bare name next to it stays a string.
  test('name=ENV names the variable a placeholder-mode secret is delivered as', async () => {
    posted = [];
    expectOk(await pt(['sandbox', 'create', '-t', 'pt-base', '--no-wait',
      '--secret', 'openai=OPENAI_API_KEY', '--secret', 'stripe-live']));
    expect(lastCreate().secrets).toEqual([{ secret: 'openai', env: 'OPENAI_API_KEY' }, 'stripe-live']);
  });

  // An empty `secrets: []` on a create is not the same request as no `secrets`
  // key at all, and sending one where the user asked for nothing is a change to
  // a body the control plane parses.
  test('no --secret sends no `secrets` key at all', async () => {
    posted = [];
    expectOk(await pt(['sandbox', 'create', '-t', 'pt-base', '--no-wait']));
    expect('secrets' in lastCreate()).toBe(false);
  });
});

describe('pt sandbox secrets', () => {
  test('renders alias/header/hosts/state and the roll-up, and leaks nothing', async () => {
    const r = await pt(['sandbox', 'secrets', SBX]);
    expect(r.code).toBe(0);
    expect(r.out).toContain('stripe');
    expect(r.out).toContain('authorization');
    expect(r.out).toContain('api.stripe.com');
    expect(r.out).toContain('arming');
    expect(r.err).toContain('set arming');            // roll-up + epochs on the note line
    const all = r.out + r.err;
    expect(all).not.toContain(LEAK);
    expect(all).not.toContain('pt_secret_');
    expect(all).not.toContain('value_enc');
  });

  test('-o json is the projected read model — a poisoned response is stripped', async () => {
    const r = await pt(['sandbox', 'secrets', SBX, '-o', 'json']);
    expect(r.code).toBe(0);
    const body = JSON.parse(r.out);
    expect(body.state).toBe('arming');
    expect(body.epoch).toBe(4);
    expect(body.secrets[0].alias).toBe('stripe');
    // This is the whole reason the command goes through the SDK rather than
    // ctx.client: the server here IS returning a value, and none of it can
    // reach stdout.
    expect(Object.keys(body)).not.toContain('value');
    expect(Object.keys(body.secrets[0])).not.toContain('value');
    expect(Object.keys(body.secrets[0])).not.toContain('placeholder');
    expect(r.out).not.toContain('sk_live_');
  });
});

describe('pt secret bind — alias, and the spelling it shipped with', () => {
  test('--alias reaches the wire', async () => {
    posted = [];
    const r = await pt(['secret', 'bind', 'stripe', '--sandbox', SBX, '--alias', 'stripe']);
    expect(r.code).toBe(0);
    const body = posted.find((c) => c.path === '/v1/secrets/bindings')!.body;
    expect(body).toEqual({ sandbox_id: SBX, secret: 'stripe', alias: 'stripe', env_name: 'stripe' });
    expect(r.out + r.err).not.toContain(LEAK);
  });

  test('--env-name still works and is not advertised in --help', async () => {
    posted = [];
    const r = await pt(['secret', 'bind', 'stripe', '--sandbox', SBX, '--env-name', 'STRIPE']);
    expect(r.code).toBe(0);
    const body = posted.find((c) => c.path === '/v1/secrets/bindings')!.body;
    expect(body.alias).toBe('STRIPE');
    expect(body.env_name).toBe('STRIPE');

    // Hidden means UNDECLARED: citty parses an undeclared flag and hands it
    // through, but never lists it in --help. One field, one name taught.
    const declared = Object.keys((secretCommand.subCommands as any).bind.args);
    expect(declared).toContain('alias');
    expect(declared).not.toContain('env-name');
  });

  test('two spellings that disagree, or neither, are refused before anything is sent', () => {
    expect(() => readBindAlias({ alias: 'a', 'env-name': 'b' })).toThrow(CliError);
    expect(() => readBindAlias({})).toThrow(CliError);
    // Agreeing is not a conflict — a script that migrated to --alias but still
    // exports the old variable must not start failing.
    expect(readBindAlias({ alias: 'a', 'env-name': 'a' })).toBe('a');
    expect(readBindAlias({ 'env-name': 'STRIPE' })).toBe('STRIPE');
    expect(readBindAlias({ alias: 'stripe' })).toBe('stripe');
  });
});
