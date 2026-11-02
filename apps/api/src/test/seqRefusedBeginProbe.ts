// A refused BEGIN under a one-round-trip hand-over, for seqStream.fresh.int.test.ts.
//
// A child process: the database client reads DATABASE_URL once, at import,
// and here it must point at a proxy that rewrites the next `begin` on the
// wire so the server refuses it. A pump with fake hosts then takes one op
// from replica A; the hand-over's first BEGIN is the one refused. Prints one
// JSON line: what the sequencer decided, the log's rows, and what replica B
// was pushed. Whatever ran behind the refused BEGIN must not have committed
// on its own: the op is in the log once, and B is pushed it.
import postgres from 'postgres';

const real = new URL(process.env.REAL_URL!);
const state = { corrupt: false, hit: 0 };
const listener = Bun.listen<any>({
  hostname: '127.0.0.1', port: 0,
  socket: {
    async open(client) {
      client.data = { pending: [] };
      client.data.upstream = await Bun.connect({
        hostname: real.hostname, port: Number(real.port || 5432),
        socket: { data(_u, c) { client.write(new Uint8Array(c)); }, close() { client.end(); }, error() { client.end(); } },
      });
      for (const p of client.data.pending) client.data.upstream.write(p);
      client.data.pending = [];
    },
    data(client, chunk) {
      const copy = Buffer.from(chunk);
      if (state.corrupt) {
        const at = copy.indexOf('begin\0');
        if (at !== -1) { copy[at + 1] = 0x58; state.corrupt = false; state.hit++; }
      }
      if (client.data.upstream) client.data.upstream.write(copy); else client.data.pending.push(copy);
    },
    close(c) { c.data.upstream?.end(); },
    error(c) { c.data.upstream?.end(); },
  },
});
const prox = new URL(process.env.REAL_URL!);
prox.hostname = '127.0.0.1';
prox.port = String(listener.port);
process.env.DATABASE_URL = prox.toString();

const pg = postgres(process.env.REAL_URL!, { max: 2, onnotice: () => {} });
const { makeOrg, makeHost, cleanupOrg } = await import('./factories');
const { setConfig, K } = await import('../config');
const { VOL_V_SEQ_STREAM } = await import('../vol/meta');
const { newVolumeId } = await import('../vol/paths');
const { newReplicaId } = await import('../vol/nodeReplicas');
const { createSeqPump } = await import('../vol/seqPump');

for (const k of [K.VOLUMES_ENABLED, K.VOL_V1_ENABLED, K.VOL_NODE_SHARE, K.VOL_NODE_SHARE_XNODE, K.VOL_SEQ_STREAM]) await setConfig(k, true, 'seqRefusedBeginProbe');
const ORG = await makeOrg(pg);
const hostA = await makeHost(pg, { state: 'ready', unarchiveRefsV: 1 });
const hostB = await makeHost(pg, { state: 'ready', unarchiveRefsV: 1 });
const FP = 'e'.repeat(64);
await pg`UPDATE hosts SET vol_v = ${VOL_V_SEQ_STREAM}, vol_config_fingerprint = ${FP} WHERE id IN (${hostA}, ${hostB})`;
const id = newVolumeId();
const ra = newReplicaId();
const rb = newReplicaId();
await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, sync_mode)
         VALUES (${id}, ${ORG}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, 1, 'drive')`;
await pg`INSERT INTO volume_node_replicas (id, volume_id, org_id, host_id, epoch, state) VALUES
         (${ra}, ${id}, ${ORG}, ${hostA}, 1, 'open'), (${rb}, ${id}, ${ORG}, ${hostB}, 1, 'open')`;

const reps = [
  { id: ra, volumeId: id, orgId: ORG, hostId: hostA, epoch: 1, ip: 'ip-a' },
  { id: rb, volumeId: id, orgId: ORG, hostId: hostB, epoch: 1, ip: 'ip-b' },
];
const mk = (cs: number, p: string) => ({ clientSeq: cs, path: p, op: 'mkdir', vid: '01ARZ3NDEKTSV4RRFFQ69G5FA' + 'ABCDEFGHJKMNPQRSTVWXYZ'[cs % 22], baseVid: '', size: 0, mode: 0o40755, uid: 0, gid: 0, mtimeNs: '1' });
let pending: any[] = [mk(1, 'warm')];
const pushed: number[] = [];
const transport = {
  async pull(where: string, body: any, signal: AbortSignal) {
    for (const a of body.acks) if (a.replicaId === ra) pending = pending.filter((o) => o.clientSeq > a.upTo);
    const end = Date.now() + 40;
    while (Date.now() < end && !signal.aborted) {
      if (where === 'ip-a' && pending.length) return { batches: [{ replicaId: ra, epoch: 1, boot: 'b', ops: pending.slice() }] };
      await Bun.sleep(2);
    }
    if (signal.aborted) throw new Error('aborted');
    return { batches: [] };
  },
  async push(_where: string, body: any) {
    for (const e of body.entries) pushed.push(e.seq);
    return { cursor: body.last, applied: body.entries.length, there: 0, kept: 0 };
  },
};
const pump = createSeqPump({ isLeader: () => true, transport, list: async () => reps, waitMs: 40, log: () => {} });
await pump.tick();
const waitFor = async (f: () => boolean) => { const end = Date.now() + 10_000; while (!f() && Date.now() < end) await Bun.sleep(5); };
await waitFor(() => pushed.length === 1 && pending.length === 0);
const ow = console.warn;
console.warn = () => {};
state.corrupt = true;
pending.push(mk(2, 'x'));
await waitFor(() => pushed.length === 2 && pending.length === 0);
console.warn = ow;
await pump.stop();
const rows = await pg`SELECT seq::int, path FROM volume_drive_log WHERE volume_id = ${id} ORDER BY seq`;
console.log(JSON.stringify({ refused: state.hit, rows: rows.map((r: any) => [r.seq, r.path]), pushed, stats: pump.stats() }));
await pg`DELETE FROM volume_drive_log WHERE volume_id = ${id}`;
await pg`DELETE FROM volume_node_replicas WHERE volume_id = ${id}`;
await pg`DELETE FROM volume_billing_intervals WHERE resource_id = ${id}`.catch(() => {});
await pg`DELETE FROM volumes WHERE id = ${id}`.catch(() => {});
await pg`DELETE FROM hosts WHERE id IN (${hostA}, ${hostB})`.catch(() => {});
await cleanupOrg(pg, ORG).catch(() => {});
await pg.end();
process.exit(0);
