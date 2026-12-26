# Cold prepared statements

**Status:** design. Measured on prod and proven on a local rig on 2026-10-31. Nothing has shipped. The decision is which fix to build; the A/B plan below gates whichever one it is.

## The cost

The control plane talks to the EU database in PlanetScale Frankfurt at ~15 ms per round trip ([multi-region-db.md](../multi-region-db.md)). postgres.js uses named prepared statements on the direct endpoint (`db/prepare.ts`). The first time a connection runs a parameterized statement, that statement costs **two sequential round trips**, and everything queued behind it on the connection waits:

1. `Parse` + `Describe` + `Flush`, then wait for `ParameterDescription`. The client needs the server's parameter types before it can encode `Bind`.
2. `Bind` + `Execute`, then wait for the result.

A warm statement is `Bind` + `Execute` and pipelines with its neighbours.

Rig: patched postgres 3.4.9, through a proxy that delays every server byte by 15 ms. The transaction is shaped like `vol/rootVolume.ts assertSingleWriter`: an advisory lock, a row lock, four parameterized reads and an update, all sent before anything is awaited.

| | first run on a fresh connection | the same transaction again |
|---|---|---|
| `prepare: true` (prod) | **~20 round trips**, 302–315 ms | **2.5 round trips**, 37–48 ms |
| `prepare: false` | ~20 round trips | ~20 round trips |

## Why prod pays it on the rare paths

A request-pool connection lives about 4 minutes. Prod was sampled 2026-10-31 at 04:05Z: ~7 new connections a minute in a pool of 24, and the dead ones were 174–264 s old. About half of the closes are FINs from PlanetScale's edge, the rest are our own 30 s idle closes; the ctl pool lives over 10 minutes. A statement used a few times a minute across 24 connections is therefore nearly always unprepared on whichever connection it lands on.

The create path with volume mounts is the clearest case:

| prod, 2026-10-31 | 0 mounts | 1 mount | 2 mounts |
|---|---|---|---|
| status p50 (8 GiB+, 2 h) | 0.65–0.69 s | 1.14–1.25 s | 1.62–1.78 s |
| CP part (created → acked) | ~0.12 s | ~0.45 s | ~0.6 s |
| `[create-timing]` total p50 | 175 ms (n=599) | 967 ms for all mount creates (n=49) | |

The CP's time inside the command's transaction, before a host can see the command, is wider than create. `host_commands.created_at` is `now()`, the transaction start, so `acked_at - created_at` is that transaction plus delivery. Prod, 2 h, 2026-10-31:

| op | no mounts, p50 | with mounts, p50 / p90 |
|---|---|---|
| sandbox.create | 0.081 s (n=1,542) | 0.521 / 0.785 s (n=138) |
| sandbox.start | 0.030 s (n=929) | 0.110 / 0.927 s (n=185) |
| sandbox.stop | 0.033 s (n=931) | 0.063 / 1.291 s (n=232) |

The top mount phases are `w_single_writer` 165 ms, `writes` 161, `reserve` 65, `p_mounts` 65, `pm_departing` 50, `schedule` 46, `w_mount_rows` 30, `pm_tplcaps` 27 and `pm_checks` 27. `assertSingleWriter` already sends everything before awaiting. At 165 ms it is the cold arithmetic: about 7 cold statements at about 2 round trips each.

## Options

### 1. Bind before the describe — rejected

`Bind` encodes each parameter with the type the server described. Without that, jsonb becomes `JSON.stringify`, and arrays and timestamps get their own serializers. A JS object would be sent as `'[object Object]'`. Unsafe for any statement with object or array parameters.

### 2. Describe ahead

When the queue holds several cold statements, send every `Parse` + `Describe` first (one round trip), then every `Bind` + `Execute` in order (one more). N cold statements cost ~2 round trips instead of ~2N.

- **Protocol risk: high.** connection.js attributes every reply to `query`, the head of the queue. With several describes outstanding, `ParameterDescription` and `RowDescription` for statement 2 arrive before statement 1 has executed. So the patch needs a second reply cursor for describe-phase messages (`ParseComplete`, `ParameterDescription`, `RowDescription`/`NoData`), separate from the execute-phase cursor.
- An error in any describe must fail that statement and everything sent after it in the transaction, exactly as an error does today.
- Gain: every cold path, not just mounts.

### 3. Fewer connection deaths

Raise the floor and stop our own idle closes: `PT_DB_POOL_MIN` (db/client.ts already re-dials up to it every 15 s) and a longer `idle_timeout`.

- **Protocol risk: none.** It's an env change and an owner call (prod env).
- Gain: partial. Half the deaths are PlanetScale's, so this lowers the cold rate but cannot remove it.

### 4. Prepare on open

When a connection opens, prepare the known hot statements before it serves traffic. postgres.js already has the prepare-only call: `describe()` (`onlyDescribe`) sends `Parse` + `Describe` + `Sync` and stores the statement in the connection's cache.

- A statement is found only by exact text plus inferred parameter types (`signature = types + string`). The set to warm must therefore be recorded from real traffic, for example from postgres.js's `debug(id, string, parameters, types)` hook, not hand-written.
- Cost per open: describes are sequential today (`onlyDescribe` stops the pipeline), so K statements cost K round trips on each new connection. Those round trips must not land on the request that opened it. Warm the connection before it joins the pool's open queue, or pipeline the describes, which is option 2's problem in a smaller form.
- **Protocol risk: low to medium.** It uses an existing message sequence, but changes when a connection becomes available.
- Gain: the warmed set only. K = 30 covers the create path's mount statements.

### Recommendation

1. Do **3** now if the owner agrees. It's the cheapest, and it is measurable from `pgbirths` (scratchpad `pgbirths.py`) and from `[create-timing]` for mount creates.
2. Then build **4**, warming before a connection joins the pool, from a recorded hot set, capped at 30 statements per open.
3. Keep **2** for later: it's the general fix, and the riskiest.

## A/B gate, whichever option ships

1. **Rig latency test** (new int test, the delay proxy from `db.beginPipelined.int.test.ts` at 15 ms). The assertSingleWriter-shaped transaction on a freshly opened connection must take ≤ 4 round trips. Today it takes ~20.
2. **Concurrency.** Run the three concurrency files 20× on main and 20× on the branch through `scripts/test-files.sh` in oven/bun:1.4.2 against postgres:16 (`max_connections=200`): `api/sandboxes.delete-releases-capacity`, `vol/service`, `vol/subimageSingleFlight`, plus `db.beginPipelined` and `db/zombieBackends`. Failure rates must be equal; a higher rate on the branch is the patch. This is the rule from #2376, whose first version merged transactions onto one backend.
3. **Dev soak, 1 h before/after.** `[db.dropped]`/`[db.unsent]`, SATURATED, aborted transactions and lock waiters must not rise. The giga devwatch diff must show newly_failing = 0.
4. **Prod.** `[create-timing]` total and `w_single_writer` for mount creates, one hour before and after. Expect 967 → ~400 ms for the CP part if the mount statements are warm.

## The probe

```ts
// bun run coldprobe.ts with DATABASE_URL set; needs the repo's patched postgres.
import postgres from 'postgres';
const DELAY = 15;
const target = new URL(process.env.DATABASE_URL!);
const listener = Bun.listen<{ up?: any; pending: Uint8Array[] }>({ hostname: '127.0.0.1', port: 0, socket: {
  async open(c) { c.data = { pending: [] };
    c.data.up = await Bun.connect({ hostname: target.hostname, port: Number(target.port || 5432), socket: {
      data(_u, ch) { const b = new Uint8Array(ch); setTimeout(() => c.write(b), DELAY); }, close() { c.end(); }, error() { c.end(); } } });
    for (const p of c.data.pending) c.data.up.write(p); c.data.pending = []; },
  data(c, ch) { const b = new Uint8Array(ch); c.data.up ? c.data.up.write(b) : c.data.pending.push(b); },
  close(c) { c.data.up?.end(); }, error(c) { c.data.up?.end(); } } });
const via = new URL(process.env.DATABASE_URL!); via.hostname = '127.0.0.1'; via.port = String(listener.port);
async function once(sql: ReturnType<typeof postgres>, tag: string) {
  const t0 = performance.now();
  await sql.begin(async (tx) => {
    const sent: Promise<unknown>[] = []; const send = (q: any) => { sent.push(q); q.catch(() => {}); return q; };
    send(tx`SELECT pg_advisory_xact_lock(hashtext(${'rootvol:' + tag}))`);
    send(tx`SELECT 1 FROM cp_probe WHERE id IN (${1}, ${2}) ORDER BY id FOR NO KEY UPDATE`);
    send(tx`SELECT v FROM cp_probe WHERE id = ${1}`);
    send(tx`SELECT id, v FROM cp_probe WHERE id = ${2} AND v IS NOT NULL`);
    send(tx`SELECT count(*) FROM cp_probe WHERE v = ${'x'}`);
    send(tx`SELECT max(id) FROM cp_probe WHERE id > ${0}`);
    send(tx`UPDATE cp_probe SET v = ${'y'} WHERE id = ${2} AND v <> ${'never'}`);
    await Promise.all(sent);
  });
  return performance.now() - t0;
}
const admin = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => {} });
await admin`CREATE TABLE IF NOT EXISTS cp_probe (id int primary key, v text)`;
await admin`INSERT INTO cp_probe VALUES (1,'x'),(2,'y') ON CONFLICT DO NOTHING`;
for (const prepare of [true, false]) {
  const sql = postgres(via.toString(), { max: 1, prepare, onnotice: () => {}, fetch_types: false });
  await sql`SELECT 1`;
  const cold = await once(sql, 'a'), w1 = await once(sql, 'b'), w2 = await once(sql, 'c');
  console.log(`prepare=${prepare} cold=${(cold / DELAY).toFixed(1)} RT, warm=${(w1 / DELAY).toFixed(1)}/${(w2 / DELAY).toFixed(1)} RT`);
  await sql.end();
}
await admin`DROP TABLE cp_probe`; await admin.end(); listener.stop(true); process.exit(0);
```
