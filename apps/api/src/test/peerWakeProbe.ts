// The OTHER control plane, for peerWake.int.test.ts.
//
// Boots the REAL server as the us-east control plane (importing server.ts runs
// Bun.serve, the auth middleware, the /internal/* gate and the new
// /internal/wake/:hostId route) and then does what a us-east host does: holds one
// long-poll window open on THIS process's waiter map. The parent test is the EU
// control plane that enqueues; the only way this window ends early is the nudge
// arriving over HTTP and being admitted by the real auth stack.
//
// A child process rather than an in-process second app because the wake bus is a
// module-level Map: two control planes are two processes, and the test is worth
// nothing if both "sides" share one Map.
import postgres from 'postgres';

process.env.PORT = '0';           // the kernel picks; CI runs suites concurrently
process.env.PT_REGION = 'us-east';

const hostId = process.env.PROBE_HOST_ID!;
const windowMs = Number(process.env.PROBE_WINDOW_MS ?? '3000');
if (!hostId) { console.error('PROBE_HOST_ID is required'); process.exit(2); }

const pg = postgres(process.env.DATABASE_URL!, { max: 1 });
const srv = (await import('../server')).default as { port: number };
const { waitForWork } = await import('../commandWake');

// Tell the parent where we listen. Only after this line may it nudge.
console.log(`READY ${srv.port}`);

const t0 = Date.now();
const woken = await waitForWork(hostId, windowMs);
console.log(`WAIT ${JSON.stringify({ woken, at: Date.now(), waitedMs: Date.now() - t0 })}`);

// A real control plane keeps serving. Give the nudge's HTTP response time to
// flush before this process goes away, or the parent sees a closed socket
// instead of the 200 it was owed.
await Bun.sleep(750);
await pg.end();
process.exit(0);
