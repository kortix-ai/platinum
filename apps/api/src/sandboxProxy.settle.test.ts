import { afterAll, expect, mock, test } from 'bun:test';

// A proxied request body is streamed to the host edge, never buffered, so it
// takes nothing from the control plane's in-memory body budget and cannot
// overflow it. It used to be read whole and pre-charged; a body whose real
// length outgrew its pre-charge then had to be refused at settle time. Here a
// body bigger than the budget's remaining room (no content-length) reaches the
// upstream byte for byte while the budget is untouched.
//
// Run on its own (CI does: xargs -n1 bun test): the env and module mock below
// are process-global.

const MiB = 1024 * 1024;
process.env.PT_BODY_BUDGET_BYTES = String(2 * MiB);
process.env.PT_BODY_BUDGET_UNDECLARED_PRECHARGE_BYTES = String(1 * MiB);
process.env.PT_SBX_DOMAIN = 'sbx-test.example';

// The "host edge": a raw listener that reads a chunked request and replies
// with the decoded byte count once the terminating chunk arrives.
let budgetDuringUpload = -1;
let bodyBudgetStatsRef: (() => { inUseBytes: number }) | undefined;
const edge = Bun.listen({
  hostname: '127.0.0.1', port: 0,
  socket: {
    open(s) { (s as any).buf = ''; },
    data(s, chunk) {
      const st = s as any;
      st.buf += Buffer.from(chunk).toString('latin1');
      if (budgetDuringUpload < 0 && bodyBudgetStatsRef) budgetDuringUpload = bodyBudgetStatsRef().inUseBytes;
      const head = st.buf.indexOf('\r\n\r\n');
      if (head < 0 || !st.buf.endsWith('0\r\n\r\n')) return;
      let rest = st.buf.slice(head + 4);
      let received = 0;
      for (;;) {
        const nl = rest.indexOf('\r\n');
        const n = parseInt(rest.slice(0, nl), 16);
        if (n === 0) break;
        received += n;
        rest = rest.slice(nl + 2 + n + 2);
      }
      const body = JSON.stringify({ received, chunked: /transfer-encoding: chunked/i.test(st.buf.slice(0, head)) });
      s.write(`HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\n\r\n${body}`);
      s.end();
    },
    close() {}, error() {},
  },
});
process.env.PT_EDGE_PORT = String(edge.port);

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
const { proxyAdmissionStats } = await import('./proxyAdmission');
bodyBudgetStatsRef = bodyBudgetStats;

afterAll(() => { _resetBodyBudgetForTests(); edge.stop(true); });

// A ULID-shaped preview id (sandboxProxy.isSandboxShortId).
const host = `8080-${'01se77e'.padEnd(26, '0')}.eu-west.sbx-test.example`;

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

test('an undeclared body larger than the budget has room for is streamed, not charged or refused', async () => {
  // Another body already holds a quarter of the budget.
  const other = await acquireBodyBudget(MiB / 2);
  try {
    const bytes = Math.floor(1.8 * MiB);
    const req = new Request(`http://${host}/upload`, {
      method: 'POST', headers: { host }, body: undeclaredBody(bytes), duplex: 'half',
    } as RequestInit);
    expect(req.headers.get('content-length')).toBeNull();

    const res = await proxySandboxRequest(req);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: bytes, chunked: true });
    // Only the other body was ever held, during the upload as after it.
    expect(budgetDuringUpload).toBe(MiB / 2);
    expect(bodyBudgetStats().inUseBytes).toBe(MiB / 2);
    expect(bodyBudgetStats().activeTransfers).toBe(0);
    expect(proxyAdmissionStats().active).toBe(0);
  } finally {
    other();
  }
  expect(bodyBudgetStats().inUseBytes).toBe(0);
});
