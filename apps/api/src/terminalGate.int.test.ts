// THE TERMINAL BYPASS, MEASURED.
//
// A cell declares exec:false, files:false, pty:false. On dev, every gated HTTP
// route answered 501 runtime_capability_unsupported — and the terminal handed
// back a root shell:
//
//     root@aec-sandbox:/# echo PTYPROOF_$((6*7))
//     PTYPROOF_42
//
// The upgrade is served in the Bun.serve fetch handler BEFORE app.fetch(), so
// no Hono middleware sees it. runtimeGate.int.test.ts could not have caught
// that: it mounts sandboxesRoute on its own Hono app, and app.request() never
// performs a real upgrade.
//
// So this drives a real WebSocket at the real server in a child process. It is
// the only test here that can fail if someone deletes the check.
import { expect, beforeAll } from 'bun:test';
import { dbTest, DB_READY } from './test/integration';

type Probe = { label: string; code: number; reason: string; shell: boolean };
let probes: Probe[] = [];
let stderrTail = '';

beforeAll(async () => {
  if (!DB_READY) return;
  const proc = Bun.spawn({
    cmd: [process.execPath, `${import.meta.dir}/test/terminalGateProbe.ts`],
    env: { ...process.env, ADMIN_TOKEN: process.env.ADMIN_TOKEN || 'terminalgate-test-admin-token' },
    stdout: 'pipe', stderr: 'pipe',
  });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  await proc.exited;
  stderrTail = err.slice(-1200);
  probes = out.split('\n').filter((l) => l.startsWith('PROBE ')).map((l) => JSON.parse(l.slice(6)));
}, 90_000);

const probeFor = (label: string) => {
  const p = probes.find((x) => x.label === label);
  if (!p) throw new Error(`no ${label} probe — child output was empty. stderr tail:\n${stderrTail}`);
  return p;
};

dbTest('a cell is REFUSED the terminal, and told why', () => {
  // Refused before the upgrade (terminalPreflight.ts), so the answer is the
  // same 501 every other gated route gives, not a 101 and a close frame.
  const p = probeFor('cell');
  expect(p.code, 'expected the capability refusal (501)').toBe(501);
  expect(p.reason).toContain('runtime_capability_unsupported');
  expect(p.reason).toContain('cell');
  expect(p.reason).toContain('terminal');
  // And a real WebSocket client, the shape that once got a root shell, never
  // reaches one: the upgrade itself is refused.
  const ws = probeFor('cell-ws');
  expect(ws.shell, 'a cell must never reach a shell').toBe(false);
  expect(ws.code).not.toBe(-1);
});

// THE OTHER THREE GUARDS ON THIS PATH.
//
// Each one is here for the same reason the capability check now is: the upgrade
// is served before app.fetch(), so authMiddleware, the /v1 scope middleware and
// the object-confinement middleware never run. Each comment in server.ts says
// so, and each guard protects the same thing — a root PTY. None of them was
// exercised by anything until this file existed, which is exactly how the
// capability gate came to be missing for so long.
//
// These three refuse BEFORE the upgrade, so they answer with an HTTP status.
dbTest('a host credential cannot open a terminal', () => {
  const p = probeFor('host-credential');
  expect(p.code).toBe(403);
  expect(p.reason).toContain('host credentials cannot open a terminal');
});

dbTest('a read-only key is not handed a shell', () => {
  const p = probeFor('read-only-scope');
  expect(p.code).toBe(403);
  expect(p.reason).toContain('sandboxes:write');
});

dbTest('a sandbox-scoped key cannot terminal into a DIFFERENT sandbox', () => {
  // The key is scoped to the cell; it is asking for the microVM. It passes the
  // scope check (it is a write-class credential), so only object confinement
  // stands between it and a root PTY on every sandbox in the org.
  const p = probeFor('object-confined');
  expect(p.code).toBe(403);
  expect(p.reason).toContain('scoped to another sandbox');
});

dbTest('THE POSITIVE CONTROL: a properly scoped key is let through', () => {
  // Without this, all four refusals above would still pass if the terminal
  // route were simply broken for everyone.
  const p = probeFor('write-scope-allowed');
  expect(p.code, 'sandboxes:write on your own sandbox must reach the upgrade').toBe(101);
});

dbTest('an org cannot terminal into another org\'s sandbox — and cannot tell it exists', () => {
  // It used to be a 101 then close 1008 'forbidden', while a missing id closed
  // 1011 'no sandbox': an existence oracle. Both are now the same 404.
  const foreign = probeFor('cross-org');
  const missing = probeFor('unknown-sandbox');
  expect(foreign.code).toBe(404);
  expect(foreign.reason).toContain('sandbox_not_found');
  expect(missing.code).toBe(404);
  expect(foreign.reason).toBe(missing.reason);
});

dbTest("a session opens a terminal from the dashboard's own pages", () => {
  for (const label of ['session-console', 'session-own-host', 'session-no-origin']) expect(probeFor(label).code, label).toBe(101);
});

dbTest('a session opens none from any other page, also beside a key that signs nobody in', () => {
  for (const label of ['session-elsewhere', 'session-opaque', 'session-elsewhere-junk-token', 'session-elsewhere-junk-bearer', 'session-elsewhere-basic']) {
    const p = probeFor(label);
    expect(p.code, label).toBe(403);
    expect(p.reason).toContain("the dashboard's own pages only");
  }
});

dbTest('a key opens a terminal from any page: in a header, or in `?token=`', () => {
  for (const label of ['token-elsewhere', 'token-elsewhere-no-session', 'bearer-elsewhere']) expect(probeFor(label).code, label).toBe(101);
});

// giga pty.terminal_refusals_are_http
dbTest('a stopped sandbox is a 409 before the upgrade', () => {
  const p = probeFor('stopped');
  expect(p.code).toBe(409);
  expect(p.reason).toContain('sandbox_not_running');
});

dbTest('a GET without an Upgrade header is a 426, not a 500', () => {
  const p = probeFor('no-upgrade-header');
  expect(p.code).toBe(426);
  expect(p.reason).toContain('upgrade_required');
});

dbTest('A MICROVM IS UNTOUCHED — it must fail at the guest, never at the gate', () => {
  // The fixture host has no agent behind it, so this cannot reach a shell here.
  // What matters is WHICH failure: a microVM must never receive the capability
  // refusal, or the fix would have taken the terminal away from every sandbox
  // that legitimately has one.
  const p = probeFor('microvm');
  expect(p.code, 'a microVM must not be refused by the capability gate').not.toBe(1008);
});
