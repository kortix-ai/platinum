import { afterAll, expect, mock, test } from 'bun:test';

// A proxied body with no content-length is admitted on a small pre-charge and
// settled to its real length once read. When the real length no longer fits,
// settle() ends the lease and throws BodyBudgetExhausted. That throw used to
// escape proxySandboxRequest (Bun.serve has no error handler), so the client
// got a bare 500 instead of the 503 + retry-after every other budget refusal
// returns. This drives the real handler with the route lookup faked.
//
// Run on its own (CI does: xargs -n1 bun test): the env and module mock below
// are process-global.

const MiB = 1024 * 1024;
process.env.PT_BODY_BUDGET_BYTES = String(2 * MiB);
process.env.PT_BODY_BUDGET_UNDECLARED_PRECHARGE_BYTES = String(1 * MiB);
process.env.PT_SBX_DOMAIN = 'sbx-test.example';

// Nothing listens here: a request that got past admission would fail to dial,
// which is a different status than the one asserted.
const dead = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
process.env.PT_EDGE_PORT = String(dead.port);
dead.stop(true);

const real = await import('./db/client');
const ROUTE = {
  sbx_id: 'sbx_01SETTLE', public_ip: '127.0.0.1', state: 'running', internal_ip: '172.16.0.3',
  org_id: 'org_settle', user_id: null, exposed_ports: [8080], metadata: {}, internal_org: false, deleted_at: null,
};
mock.module('./db/client', () => ({
  ...real,
  sql: () => Promise.resolve([ROUTE]),
  db: { execute: () => Promise.resolve([]) },
}));

const { proxySandboxRequest } = await import('./sandboxProxy');
const { acquireBodyBudget, bodyBudgetStats, _resetBodyBudgetForTests } = await import('./bodyBudget');

afterAll(() => _resetBodyBudgetForTests());

const host = '8080-01settle.eu-west.sbx-test.example';

function undeclaredBody(bytes: number): ReadableStream<Uint8Array> {
  let left = bytes;
  return new ReadableStream({
    pull(c) {
      if (left <= 0) return c.close();
      const n = Math.min(left, 256 * 1024);
      left -= n;
      c.enqueue(new Uint8Array(n).fill(65));
    },
  });
}

test('a settle that overflows the budget is a 503 with retry-after, not a thrown 500', async () => {
  // Another body already holds a quarter of the budget.
  const other = await acquireBodyBudget(MiB / 2);
  try {
    const req = new Request(`http://${host}/upload`, {
      method: 'POST', headers: { host }, body: undeclaredBody(1.8 * MiB), duplex: 'half',
    } as RequestInit);
    expect(req.headers.get('content-length')).toBeNull();

    const res = await proxySandboxRequest(req);
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('1');
    expect(await res.text()).toContain('body-budget-exhausted');
    // The refused lease is gone; only the other body is still held.
    expect(bodyBudgetStats().inUseBytes).toBe(MiB / 2);
  } finally {
    other();
  }
  expect(bodyBudgetStats().inUseBytes).toBe(0);
});
