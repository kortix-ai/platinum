// A stand-in for a host edge's database, for verify/edge-fault-proof.py (#3249).
//
// Listens on 127.0.0.1:$FAKEPG_PORT (default 5432) and speaks enough of the
// Postgres wire protocol for the edge's own client (apps/edge/src/fakePostgres.fixture.ts).
//   FAKEPG_MODE=hang    every sandbox lookup is accepted and never answered:
//                       the 2026-11-11 shape that hung two prod edges for 490 s.
//   FAKEPG_MODE=answer  every sandbox lookup answers "no such sandbox" at once.
// FAKEPG_FIXTURE overrides the fixture path, for a copy of both files on a host.
const fixture = process.env.FAKEPG_FIXTURE ?? new URL('../apps/edge/src/fakePostgres.fixture.ts', import.meta.url).pathname;
const { startFakePostgres, TEXT } = await import(fixture);

const mode = process.env.FAKEPG_MODE ?? 'hang';
const port = Number(process.env.FAKEPG_PORT ?? 5432);
const pg = startFakePostgres((sql: string) => {
  if (/token_revocations/.test(sql)) return { columns: [{ name: 'token', type: TEXT }], rows: [] };
  if (/FROM sandboxes/.test(sql)) return { columns: [{ name: 'id', type: TEXT }], rows: [] };
  return { columns: [], rows: [] };
}, { hangIf: (sql: string) => mode === 'hang' && /FROM sandboxes/.test(sql), port });

console.log(`fakepg mode=${mode} port=${pg.port}`);
setInterval(() => console.log(`fakepg queries=${pg.queries.length} hung=${pg.hung()}`), 5_000);
