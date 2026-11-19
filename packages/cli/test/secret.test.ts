// Offline tests for `pt secret`. The HTTP calls go to a throwaway server this
// file starts, so `bun test` needs no control plane, no network and no
// credentials.
//
// Two properties are pinned here because they are the product, not the
// plumbing:
//   1. a secret value can never be passed as a command-line flag, and
//   2. no `pt secret` command can print a secret value, even when the server
//      hands one back.
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { join } from 'node:path';
import { secretCommand, rejectValueFlag } from '../src/commands/secret';
import { CliError } from '../src/context';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');

// A response body that a correct control plane never sends. If any of this
// reaches stdout, a real credential would have too.
const LEAK = 'sk_live_LEAKED_VALUE';
const POISON = {
  value: LEAK, secret_value: LEAK, plaintext: LEAK,
  placeholder: 'pt_secret_0123456789ABCDEFGHJKMNPQRS',
  value_enc: { v: 2, kid: 'k1', n: 'nonce', c: LEAK },
};
const SECRET = {
  id: 'sec_01JQXY7Z8Q0000000000000000', name: 'stripe', description: null, current_gen: 1,
  allow: ['api.stripe.com'], headers: ['authorization'], on_echo: 'block',
  created_at: '2026-07-29T00:00:00.000Z', created_by: null, last_used_at: null,
};
const BINDING = {
  id: 'sb_01JQXY7Z8Q0000000000000000', sandbox_id: 'sbx_1', secret_id: SECRET.id,
  env_name: 'STRIPE', created_at: '2026-07-29T00:00:00.000Z', revoked_at: null,
};
// An unbind whose revoke landed but whose policy re-push the host REFUSED. The
// server sends this on the 200; a client that drops it reports a datapath that
// now fails closed as a clean success.
const WARN_BINDING_ID = 'sb_01JQXY7Z8Q000000000000WARN';
const WARNING = 'the credential is revoked, but the host did not accept the updated egress policy — '
  + 'requests from this sandbox to that hostname will fail closed until the policy is re-applied';

let server: ReturnType<typeof Bun.serve>;
let apiUrl = '';
const requests: string[] = [];

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const p = new URL(req.url).pathname;
      requests.push(`${req.method} ${p}`);
      if (p.startsWith('/v1/secrets/bindings')) {
        const warn = p.endsWith(WARN_BINDING_ID) ? { warning: WARNING } : {};
        return Response.json({ ...BINDING, ...POISON, ...warn });
      }
      if (req.method === 'PATCH') return Response.json({ ...SECRET, ...POISON, current_gen: 2 });
      if (p === '/v1/secrets' && req.method === 'GET') {
        // The REAL list shape the control plane sends: {items, total, cursor}.
        // Serving the old {rows, next_cursor} double meant `pt secret list` was
        // only ever exercised against a shape the server does not produce.
        return Response.json({ items: [{ ...SECRET, ...POISON }], total: 1, cursor: null });
      }
      if (req.method === 'GET') {
        return Response.json({ ...SECRET, ...POISON, bindings: [{ ...BINDING, ...POISON }] });
      }
      if (req.method === 'DELETE') {
        return Response.json({ id: SECRET.id, name: SECRET.name, deleted: true, value_erased: true, ...POISON });
      }
      return Response.json({ ...SECRET, ...POISON }, { status: 201 });
    },
  });
  apiUrl = `http://127.0.0.1:${server.port}`;
});

afterAll(() => server?.stop(true));

async function pt(args: string[], stdin = ''): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn([process.execPath, MAIN, ...args, '--api-url', apiUrl], {
    stdin: new TextEncoder().encode(stdin),
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_OUTPUT: 'table' },
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
  ]);
  return { code, out, err };
}

/** Every leaf command under `pt secret`, with its declared args. */
function leaves(cmd: any, path: string[] = ['secret']): Array<{ path: string; args: Record<string, unknown> }> {
  const subs = cmd.subCommands as Record<string, any> | undefined;
  if (!subs) return [{ path: path.join(' '), args: cmd.args ?? {} }];
  return Object.entries(subs).flatMap(([name, sub]) => leaves(sub, [...path, name]));
}

describe('pt secret — the value is never a flag', () => {
  test('no command in the tree declares a value argument', () => {
    const offenders: string[] = [];
    for (const leaf of leaves(secretCommand)) {
      for (const arg of Object.keys(leaf.args)) {
        if (/^(value|val|secret[-_]?value|password|token)$/i.test(arg)) offenders.push(`${leaf.path} --${arg}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test('rejectValueFlag refuses every spelling and passes clean args through', () => {
    for (const flag of ['value', 'val', 'secret-value', 'secretValue']) {
      expect(() => rejectValueFlag({ [flag]: 'hunter2' })).toThrow(CliError);
    }
    expect(() => rejectValueFlag({ name: 'x', allow: 'api.example.com' })).not.toThrow();
    // an explicitly-empty flag still counts as "typed on the command line"
    expect(() => rejectValueFlag({ value: '' })).toThrow(CliError);
  });

  test('`pt secret create --value …` exits non-zero and never echoes the value', async () => {
    const r = await pt(['secret', 'create', 'stripe', '--allow', 'api.stripe.com',
      '--header', 'authorization', '--value', LEAK]);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('--value is not a flag');
    expect(r.err).toContain('shell history');
    expect(r.err + r.out).not.toContain(LEAK);   // the refusal must not repeat it
  });

  test('`pt secret rotate --value …` is refused the same way', async () => {
    const r = await pt(['secret', 'rotate', SECRET.id, '--value', LEAK]);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('is not a flag');
    expect(r.err + r.out).not.toContain(LEAK);
  });

  test('the value is accepted on stdin (the CI path) and is not in argv', async () => {
    const r = await pt(['secret', 'create', 'stripe', '--allow', 'api.stripe.com',
      '--header', 'authorization'], 'sk_live_from_stdin\n');
    expect(r.code).toBe(0);
    expect(r.out).toContain('stripe');
    expect(r.out + r.err).not.toContain('sk_live_from_stdin');
  });

  test('empty stdin is refused rather than storing an empty credential', async () => {
    const r = await pt(['secret', 'create', 'stripe', '--allow', 'api.stripe.com', '--header', 'authorization'], '');
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('value is empty');
  });
});

describe('pt secret — a value can never come back out', () => {
  const runs: Array<[string, string[], string]> = [
    ['create', ['secret', 'create', 'stripe', '--allow', 'api.stripe.com', '--header', 'authorization'], 'sk_x\n'],
    ['list',   ['secret', 'list'], ''],
    ['get',    ['secret', 'get', SECRET.id], ''],
    ['update', ['secret', 'update', SECRET.id, '--description', 'billing'], ''],
    ['rotate', ['secret', 'rotate', SECRET.id], 'sk_y\n'],
    ['rm',     ['secret', 'rm', SECRET.id], ''],
    ['bind',   ['secret', 'bind', 'stripe', '--sandbox', 'sbx_1', '--env-name', 'STRIPE'], ''],
    ['unbind', ['secret', 'unbind', BINDING.id], ''],
  ];

  for (const [name, argv, stdin] of runs) {
    test(`${name} strips value / placeholder / ciphertext from a poisoned response (table + json)`, async () => {
      for (const fmt of ['table', 'json']) {
        const r = await pt([...argv, '-o', fmt], stdin);
        expect(r.code).toBe(0);
        const all = r.out + r.err;
        expect(all).not.toContain(LEAK);
        expect(all).not.toContain('pt_secret_');
        expect(all).not.toContain('value_enc');
      }
    });
  }
});

describe('pt secret unbind — a fail-closed datapath is not a success', () => {
  test('a `warning` on the 200 is printed prominently and not as the ✓ line', async () => {
    const r = await pt(['secret', 'unbind', WARN_BINDING_ID]);
    expect(r.code).toBe(0);                       // the revoke DID land
    expect(r.err).toContain('failing closed');    // ...but it is called out
    expect(r.err).toContain('did not accept the updated egress policy');
    expect(r.err).not.toContain('✓');             // never dressed up as clean
  });

  test('a clean unbind still prints the ✓ line and no warning', async () => {
    const r = await pt(['secret', 'unbind', BINDING.id]);
    expect(r.code).toBe(0);
    expect(r.err).toContain('✓');
    expect(r.err).not.toContain('failing closed');
  });

  test('the warning survives into -o json (the SDK does not project it away)', async () => {
    const r = await pt(['secret', 'unbind', WARN_BINDING_ID, '-o', 'json']);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).warning).toContain('fail closed');
  });
});

describe('pt secret update — reachable, and still valueless', () => {
  test('the subcommand exists and declares no value argument', () => {
    const paths = leaves(secretCommand).map((l) => l.path);
    expect(paths).toContain('secret update');
    const args = Object.keys(leaves(secretCommand).find((l) => l.path === 'secret update')!.args);
    expect(args).toContain('name');
    expect(args).toContain('allow');
    expect(args.some((a) => /^(value|val|secret[-_]?value)$/i.test(a))).toBe(false);
  });

  test('--value is refused here too', async () => {
    const r = await pt(['secret', 'update', SECRET.id, '--value', LEAK]);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('is not a flag');
    expect(r.err + r.out).not.toContain(LEAK);
  });

  test('an empty patch is refused rather than sent', async () => {
    const r = await pt(['secret', 'update', SECRET.id]);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('nothing to update');
  });

  test('a wildcard --allow is refused before anything is sent', async () => {
    const r = await pt(['secret', 'update', SECRET.id, '--allow', '*.stripe.com']);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('wildcard host');
  });

  test('--name reaches the wire as a rename', async () => {
    const r = await pt(['secret', 'update', SECRET.id, '--name', 'stripe-live', '-o', 'json']);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).id).toBe(SECRET.id);
  });
});

describe('pt secret list — a bad --limit is refused, not silently defaulted', () => {
  test('--limit abc errors instead of quietly asking for the default page', async () => {
    const r = await pt(['secret', 'list', '--limit', 'abc']);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('--limit must be a positive whole number');
  });

  test('--limit 0 and a negative limit are refused too', async () => {
    for (const bad of ['0', '-5', '1.5']) {
      const r = await pt(['secret', 'list', '--limit', bad]);
      expect(r.code, `--limit ${bad}`).not.toBe(0);
    }
  });

  test('a good --limit still works and the real {items,total,cursor} shape renders', async () => {
    const r = await pt(['secret', 'list', '--limit', '10']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('stripe');
  });
});

describe('pt secret — allowlist hygiene', () => {
  test('a wildcard host is refused before anything is sent', async () => {
    const r = await pt(['secret', 'create', 'stripe', '--allow', '*.s3.amazonaws.com',
      '--header', 'authorization'], 'sk_x\n');
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('wildcard host');
  });

  test('an empty allow or header list is refused', async () => {
    const noAllow = await pt(['secret', 'create', 'stripe', '--allow', '', '--header', 'authorization'], 'sk_x\n');
    expect(noAllow.code).not.toBe(0);
    expect(noAllow.err).toContain('--allow must name at least one hostname');

    const noHeader = await pt(['secret', 'create', 'stripe', '--allow', 'api.stripe.com', '--header', ''], 'sk_x\n');
    expect(noHeader.code).not.toBe(0);
    expect(noHeader.err).toContain('--header must name at least one request header');
  });
});

describe('pt secret — names resolve to ids', () => {
  test('get and rm accept the name create and bind take', async () => {
    for (const cmd of ['get', 'rm']) {
      requests.length = 0;
      const r = await pt(['secret', cmd, 'stripe']);
      expect(r.code).toBe(0);
      expect(requests).toEqual(['GET /v1/secrets', `${cmd === 'rm' ? 'DELETE' : 'GET'} /v1/secrets/${SECRET.id}`]);
    }
  });

  test('an id is used as is and an unknown name is an error', async () => {
    requests.length = 0;
    expect((await pt(['secret', 'get', SECRET.id])).code).toBe(0);
    expect(requests).toEqual([`GET /v1/secrets/${SECRET.id}`]);
    const r = await pt(['secret', 'rm', 'nope']);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('no secret named "nope"');
  });
});
