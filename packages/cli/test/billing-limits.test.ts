// Offline tests for `pt billing`. The HTTP calls go to a throwaway server this
// file starts, so `bun test` needs no control plane, no network and no
// credentials.
//
// The property pinned here is a money one: PUT /v1/billing/limits treats `null`
// as "clear this threshold", and JSON.stringify turns NaN and ±Infinity into
// `null`. So before the fix, `--limit 100$` (or `$100`, or `1,000`) parsed to
// NaN, went out as {"usage_limit_usd":null}, and DELETED the spend cap the
// operator was trying to adjust — answered by a 200 that renders as a clean
// clear. Every test below therefore asserts on the requests the CLI actually
// made, not just on the exit code: for a bad amount the correct number of
// requests is zero.
import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');

const LIMITS = {
  usage_limit_usd: 500, usage_alert_usd: 400, period_spend_usd: 12.5,
  period_start: '2026-08-01T00:00:00.000Z', my_limit_usd: null, my_period_spend_usd: null,
};

let server: ReturnType<typeof Bun.serve>;
let apiUrl = '';
/** Every request the CLI made, in order — the subject of most of these tests. */
let seen: Array<{ method: string; path: string; query: Record<string, string>; body: any }> = [];

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      // The CLI only calls /v1/. A PTXP box's port forwarder probes every new
      // localhost listener with HEAD and GET / (User-Agent ptxp-link-probe);
      // logged, those landed in whichever test was running.
      if (!url.pathname.startsWith('/v1/')) return new Response(null, { status: 404 });
      const body = req.method === 'PUT' ? await req.json().catch(() => null) : null;
      seen.push({
        method: req.method, path: url.pathname,
        query: Object.fromEntries(url.searchParams), body,
      });
      if (url.pathname === '/v1/billing/ledger') return Response.json({ ledger: [] });
      // Echo the write back the way the real handler does, so a test that
      // wrongly reaches the wire still looks "successful" and has to be caught
      // by the request log rather than by the exit code.
      if (req.method === 'PUT') return Response.json({ ...LIMITS, ...body });
      return Response.json(LIMITS);
    },
  });
  apiUrl = `http://127.0.0.1:${server.port}`;
});

afterAll(() => server?.stop(true));
beforeEach(() => { seen = []; });

// `--api-url` is APPENDED, and a leading global flag would be hoisted to the end
// of argv anyway — either way it lands after a `--`, where citty reads it as a
// positional and the run 401s. Tests that need a terminator pass { envUrl: true }
// and route the URL through the environment instead.
async function pt(args: string[], opts: { envUrl?: boolean } = {}): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn([process.execPath, MAIN, ...args, ...(opts.envUrl ? [] : ['--api-url', apiUrl])], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_OUTPUT: 'json',
      ...(opts.envUrl ? { PLATINUM_API_URL: apiUrl } : {}),
    },
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
  ]);
  return { code, out, err };
}

const writes = () => seen.filter((r) => r.method === 'PUT');

describe('pt billing limits — a good value reaches the wire', () => {
  test('no flags reads, and never writes', async () => {
    const r = await pt(['billing', 'limits']);
    expect(r.code).toBe(0);
    expect(seen.map((s) => s.method)).toEqual(['GET']);
    expect(JSON.parse(r.out).usage_limit_usd).toBe(500);
  });

  test('--limit 250 sends the number and leaves --alert unchanged', async () => {
    const r = await pt(['billing', 'limits', '--limit', '250']);
    expect(r.code).toBe(0);
    expect(writes()).toHaveLength(1);
    expect(writes()[0].body).toEqual({ usage_limit_usd: 250 });
  });

  test('a decimal amount survives, and both flags can be set at once', async () => {
    const r = await pt(['billing', 'limits', '--limit', '99.95', '--alert', '80']);
    expect(r.code).toBe(0);
    expect(writes()[0].body).toEqual({ usage_limit_usd: 99.95, usage_alert_usd: 80 });
  });

  test('$0 is a valid ALERT threshold even though it is not a valid limit', async () => {
    const r = await pt(['billing', 'limits', '--alert', '0']);
    expect(r.code).toBe(0);
    expect(writes()[0].body).toEqual({ usage_alert_usd: 0 });
  });
});

describe('pt billing limits — the empty string is the only way to clear', () => {
  test('--limit "" sends null', async () => {
    const r = await pt(['billing', 'limits', '--limit', '']);
    expect(r.code).toBe(0);
    expect(writes()[0].body).toEqual({ usage_limit_usd: null });
  });

  test('--alert "" sends null', async () => {
    const r = await pt(['billing', 'limits', '--alert', '']);
    expect(r.code).toBe(0);
    expect(writes()[0].body).toEqual({ usage_alert_usd: null });
  });

  test('--limit= (the attached form) also clears', async () => {
    const r = await pt(['billing', 'limits', '--limit=']);
    expect(r.code).toBe(0);
    expect(writes()[0].body).toEqual({ usage_limit_usd: null });
  });

  test('whitespace is not an empty string — it must not clear the cap', async () => {
    const r = await pt(['billing', 'limits', '--limit', '   ']);
    expect(r.code).not.toBe(0);
    expect(writes()).toEqual([]);
  });

  test('a bare --limit with no value is a typo, not a clear', async () => {
    const r = await pt(['billing', 'limits', '--limit']);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('--limit needs a value');
    expect(seen).toEqual([]);
  });
});

describe('pt billing limits — a bad amount never removes the cap', () => {
  // The regression cases. Each of these used to serialise to
  // {"usage_limit_usd":null} and clear the org's spend cap.
  const badLimits: Array<[label: string, value: string, expect: RegExp]> = [
    ['a trailing dollar sign', '100$', /must be a number of US dollars/],
    ['a leading dollar sign', '$100', /must be a number of US dollars/],
    ['a thousands separator', '1,000', /must be a number of US dollars/],
    ['plain words', 'abc', /must be a number of US dollars/],
    ['Infinity', 'Infinity', /must be a number of US dollars/],
    ['-Infinity', '-Infinity', /--limit needs a value/],
    ['NaN spelled out', 'NaN', /must be a number of US dollars/],
    ['zero', '0', /must be greater than 0/],
    ['a negative amount', '-50', /--limit needs a value/],
  ];

  for (const [label, value, msg] of badLimits) {
    test(`--limit ${JSON.stringify(value)} (${label}) errors and sends NOTHING`, async () => {
      const r = await pt(['billing', 'limits', '--limit', value]);
      expect(r.code).not.toBe(0);
      expect(r.err).toMatch(msg);
      // The whole point: not merely "no null was sent" — no request at all.
      expect(seen).toEqual([]);
    });
  }

  // A word that starts with `-` is the next flag, so `--limit -50` has no value.
  // It must be refused as that, never read as "", which clears the cap.
  test('a negative typed as its own token still refuses, and does not clear', async () => {
    for (const argv of [['--limit', '-50'], ['--limit=-50'], ['--limit', '-Infinity']]) {
      seen = [];
      const r = await pt(['billing', 'limits', ...argv]);
      expect(r.code, argv.join(' ')).not.toBe(0);
      expect(seen, argv.join(' ')).toEqual([]);
    }
  });

  test('a bad --alert is refused the same way, negative included', async () => {
    for (const [value, msg] of [['12 dollars', /must be a number of US dollars/], ['-1', /cannot be negative/]] as const) {
      seen = [];
      const r = await pt(['billing', 'limits', `--alert=${value}`]);
      expect(r.code, `--alert ${value}`).not.toBe(0);
      expect(r.err).toMatch(msg);
      expect(seen).toEqual([]);
    }
  });

  test('a bad --alert does not let a good --limit through half-applied', async () => {
    const r = await pt(['billing', 'limits', '--limit', '250', '--alert', 'oops']);
    expect(r.code).not.toBe(0);
    expect(seen).toEqual([]);
  });

  test('the refusal names the flag and how to actually clear it', async () => {
    const r = await pt(['billing', 'limits', '--limit', '1,000']);
    expect(r.err).toContain('--limit');
    expect(r.err).toContain('"1,000"');       // echoes what was typed
    expect(r.err).toContain('--limit "" clears it');
  });
});

describe('pt billing ledger — a bad --limit is refused, not silently defaulted', () => {
  test('a good --limit reaches the query string', async () => {
    const r = await pt(['billing', 'ledger', '--limit', '10']);
    expect(r.code).toBe(0);
    expect(seen[0].query).toEqual({ limit: '10' });
  });

  test('garbage errors instead of quietly fetching the default page', async () => {
    for (const bad of ['abc', '0', '-5', '1.5', 'Infinity']) {
      seen = [];
      const r = await pt(['billing', 'ledger', `--limit=${bad}`]);
      expect(r.code, `--limit ${bad}`).not.toBe(0);
      expect(r.err).toContain('positive whole number');
      expect(seen).toEqual([]);
    }
  });

  test('no --limit still lists, with no query param', async () => {
    const r = await pt(['billing', 'ledger']);
    expect(r.code).toBe(0);
    expect(seen[0].query).toEqual({});
  });
});

// The empty string means opposite things on the two subcommands, and each
// meaning is load-bearing: on `limits` it is the documented clear sentinel, on
// `ledger` there is nothing to clear so it can only mean "no value". Pinned
// together so a future edit cannot quietly swap one for the other.
describe('pt billing — the empty string is a clear on limits and a no-op on ledger', () => {
  test('ledger --limit "" fetches the default page instead of failing', async () => {
    // `pt billing ledger --limit "$ROWS"` with ROWS unset is the caller here: a
    // read-only listing must not abort because a shell variable was empty.
    const r = await pt(['billing', 'ledger', '--limit', '']);
    expect(r.code).toBe(0);
    expect(seen.map((s) => s.method)).toEqual(['GET']);
    expect(seen[0].query).toEqual({});
  });

  test('ledger --limit= is the same no-op', async () => {
    const r = await pt(['billing', 'ledger', '--limit=']);
    expect(r.code).toBe(0);
    expect(seen[0].query).toEqual({});
  });

  test('limits --limit "" still clears — the ledger relaxation must not reach it', async () => {
    const r = await pt(['billing', 'limits', '--limit', '']);
    expect(r.code).toBe(0);
    expect(writes()[0].body).toEqual({ usage_limit_usd: null });
  });

  test('an empty ledger --limit is still not a licence for a swallowed token', async () => {
    const r = await pt(['billing', 'ledger', '--limit', '-5']);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('--limit needs a value');
    expect(seen).toEqual([]);
  });

  // "never typed" and "typed with no value" are different mistakes. Only the
  // first asks for the default page; letting the second reach it would restore
  // the silent no-op the row-count guard exists to stop.
  test('a bare ledger --limit is refused, not answered with the default page', async () => {
    // envUrl keeps the flag genuinely last in argv — with the url passed as a
    // flag instead, mri would hand `--api-url` over as the value.
    const r = await pt(['billing', 'ledger', '--limit'], { envUrl: true });
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('needs a value');
    expect(seen).toEqual([]);
  });

  test('ledger --limit before the end-of-options marker is refused too', async () => {
    // The marker is a terminator, never the value of the flag in front of it.
    const r = await pt(['billing', 'ledger', '--limit', '--', 'x'], { envUrl: true });
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('needs a value');
    expect(seen).toEqual([]);
  });

  test('limits and ledger agree that a bare --limit is a typo', async () => {
    const r = await pt(['billing', 'limits', '--limit'], { envUrl: true });
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('needs a value');
    expect(seen).toEqual([]);
  });
});

describe('pt billing — words after the end-of-options marker are never flags', () => {
  test('a positional spelling --limit cannot become the amount', async () => {
    const r = await pt(['billing', 'limits', '--limit', '', '--', '--limit', '999'], { envUrl: true });
    expect([r.code, r.err.includes('too many words'), seen]).toEqual([1, true, []]);
  });

  test('the same tail cannot become a ledger row count', async () => {
    const r = await pt(['billing', 'ledger', '--limit', '', '--', '--limit', '999'], { envUrl: true });
    expect([r.code, r.err.includes('too many words'), seen]).toEqual([1, true, []]);
  });

  test('a bare --limit before the marker is a typo, not a clear', async () => {
    const r = await pt(['billing', 'limits', '--limit', '--', 'x'], { envUrl: true });
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('--limit needs a value');
    expect(seen).toEqual([]);
  });
});

describe('pt billing — amounts are decimal, not whatever Number() will swallow', () => {
  // Number() honours radix literals, so these were silently accepted: 0x10 as a
  // $16 cap, 0b101 as $5, 0o17 as $15 — no typo message, no clue in the output.
  for (const bad of ['0x10', '0X10', '0b101', '0o17']) {
    test(`--limit ${bad} is refused, not read as base 16/2/8`, async () => {
      const r = await pt(['billing', 'limits', '--limit', bad]);
      expect(r.code).not.toBe(0);
      expect(r.err).toMatch(/must be a number of US dollars/);
      expect(seen).toEqual([]);
    });

    test(`ledger --limit ${bad} is refused too`, async () => {
      const r = await pt(['billing', 'ledger', '--limit', bad]);
      expect(r.code).not.toBe(0);
      expect(r.err).toContain('positive whole number');
      expect(seen).toEqual([]);
    });
  }

  // The counterweight: the check is a decimal grammar, not a digits-only one.
  // Every form here parses today and has to keep parsing.
  const good: Array<[argv: string, sent: number]> = [
    ['100', 100], ['99.95', 99.95], ['.5', 0.5], ['5.', 5], ['+5', 5], ['1e3', 1000], ['1E3', 1000], [' 250 ', 250],
  ];
  for (const [argv, sent] of good) {
    test(`--limit ${JSON.stringify(argv)} still means $${sent}`, async () => {
      const r = await pt(['billing', 'limits', '--limit', argv]);
      expect(r.code).toBe(0);
      expect(writes()[0].body).toEqual({ usage_limit_usd: sent });
    });
  }

  test('a decimal literal that overflows to Infinity is still refused', async () => {
    const r = await pt(['billing', 'limits', '--limit', '1e400']);
    expect(r.code).not.toBe(0);
    expect(seen).toEqual([]);
  });
});

describe('pt billing — a group of short flags goes in front too', () => {
  for (const group of [['-qo=json'], ['-qo', 'json'], ['-qq', '-o', 'json']]) test(group.join(' '), async () => {
    const r = await pt([...group, 'billing', 'limits', '--limit', '50']);
    expect([r.code, r.err, JSON.parse(r.out)]).toEqual([0, '', expect.any(Object)]);
    expect(seen.length).toBeGreaterThan(0);
  });
});

describe('pt billing — a repeated flag is named for what it is', () => {
  test('--limit twice says so instead of blaming a comma', async () => {
    const r = await pt(['billing', 'limits', '--limit', '100', '--limit', '200']);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('--limit was given more than once');
    // The old message complained about the thousands separator in "100,200",
    // a string the operator never typed.
    expect(r.err).not.toContain('100,200');
    expect(seen).toEqual([]);
  });

  test('--alert twice, and a repeat that includes the clear sentinel', async () => {
    for (const argv of [['--alert', '10', '--alert', '20'], ['--limit', '', '--limit', '200']]) {
      seen = [];
      const r = await pt(['billing', 'limits', ...argv]);
      expect(r.code, argv.join(' ')).not.toBe(0);
      expect(r.err).toContain('was given more than once');
      expect(seen, argv.join(' ')).toEqual([]);
    }
  });

  test('a repeated ledger --limit is refused, not joined into garbage', async () => {
    const r = await pt(['billing', 'ledger', '--limit', '10', '--limit', '20']);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('--limit was given more than once');
    expect(seen).toEqual([]);
  });
});

// The default parser drops a flag it does not know and reads -limit as five one-letter flags, so each of these used to
// run the command without what was asked for.
test('pt billing — a line that says something the command does not take sends no request', async () => {
  const lines = [
    ['limits', '--limits', '250'], ['limits', '-limit', '250'], ['limits', '--limit', '250', '--alrt', '200'], ['limits', '--limit', '250', '200'],
    ['limits', '--limit', '250', '--quiet=no'], ['limits', '--limit', '250', '-o', 'jsn'], ['--limit', '250', 'limits'], ['ledger', '10'], ['usage', '--limit', '5'],
  ];
  const codes = await Promise.all(lines.map(async (l) => (await pt(['billing', ...l], { envUrl: true })).code));
  expect([codes, seen]).toEqual([lines.map(() => 1), []]);
}, 30_000);

test('pt billing — the flags every command has still go in front too', async () => {
  const r = await pt(['-q', '--output', 'json', 'billing', 'limits', '--limit', '250'], { envUrl: true });
  expect([r.code, writes().map((w) => w.body)]).toEqual([0, [{ usage_limit_usd: 250 }]]);
  const g = await pt(['--no-debug', 'billing', 'limits', '--limit', '250', '--limit=250', '--debug', '--no-debug', '-qo', 'json', '-q'], { envUrl: true });
  expect([g.code, g.err, writes().length]).toEqual([0, '', 2]);
}, 30_000);
