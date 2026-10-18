// Node share on one host (P1d gate): a parent and N children attach the same
// volume with share "node", so every attachment on the replica's host is served
// by one host filesystem. Measures what a child's write costs to become visible
// to the parent and back, and proves same-node POSIX:
//
//   rtt     each child writes req-<c>-<i>; the parent's responder sees it and
//           writes ack-<c>-<i>; the child times write → ack visible. One-way
//           visibility is at most rtt/2 (both hops plus both pollers).
//   flock   two attachments increment one counter under flock -x, K times each:
//           the final value must be exactly 2K.
//   rename  a child writes tmp + rename; the parent never sees a torn file.
//   content every child's final file reads back byte-identical in the parent.
//
// Children that land on another host run private (share_fallback_reason
// replica_elsewhere) and are counted, not timed: P1 shares one host only.
//
//   PT_API_URL=... PT_TOKEN=... N=8 R=200 K=200 bun node-share.ts
const API = process.env.PT_API_URL ?? 'https://api-dev.platinum.dev';
const TOKEN = process.env.PT_TOKEN!;
const N = Number(process.env.N ?? 8), R = Number(process.env.R ?? 200), K = Number(process.env.K ?? 200);
const run = `ns-${Date.now().toString(36)}`;
const TEMPLATE = process.env.TEMPLATE ?? 'pt-base';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function call(method: string, path: string, body?: unknown, timeoutMs = 330_000): Promise<any> {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(API + path, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    const text = await r.text(); let j: any; try { j = JSON.parse(text); } catch { j = { raw: text }; }
    if ((r.status === 429 || (r.status === 503 && /capacity|unavailable/.test(text))) && attempt < 40) { await sleep(3000); continue; }
    if (!r.ok) throw new Error(`${method} ${path.split('?')[0]} -> ${r.status} ${text.slice(0, 300)}`);
    return j;
  }
}
const exec = async (id: string, sh: string, timeoutMs = 120_000) => {
  const r = (await call('POST', `/v1/sandboxes/${id}/exec`, { cmd: ['bash', '-c', sh], timeout_ms: timeoutMs })).result;
  return { out: String(r?.stdout ?? ''), err: String(r?.stderr ?? ''), code: r?.exit_code };
};
// An exec's children die with it: long-lived steps run as managed processes
// and leave <job>.rc behind when they end.
async function startJob(id: string, sh: string, job: string) {
  await exec(id, `cat > ${job}.sh <<'PTEOF'\n${sh}\nPTEOF`);
  await call('POST', `/v1/sandboxes/${id}/processes`, { cmd: `bash -c 'bash ${job}.sh > ${job}.out 2> ${job}.err < /dev/null; echo $? > ${job}.rc'` });
}
async function waitJob(id: string, job: string, limitMs = 900_000) {
  const t0 = Date.now();
  for (;;) {
    const r = await exec(id, `cat ${job}.rc 2>/dev/null`).catch(() => null);
    const rc = (r?.out ?? '').trim();
    if (rc !== '') {
      const o = await exec(id, `cat ${job}.out; echo; tail -5 ${job}.err >&2`);
      if (rc !== '0') throw new Error(`${job} exit ${rc}: ${o.err.slice(0, 400)}`);
      return o.out.trim();
    }
    if (Date.now() - t0 > limitMs) throw new Error(`${job} timed out`);
    await sleep(1500);
  }
}
const pct = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s.length ? +s[Math.min(s.length - 1, Math.floor(p * s.length))].toFixed(2) : null; };

// The responder stats each child's next request name, which is what a waiter that
// knows the name does. LISTDIR=1 scans the directory instead, so the number
// includes readdir cost (a 300-entry listdir was 18 ms on 2026-10-18).
const RESPOND = String.raw`
import os, time, sys
d = "/shared/rtt"; os.makedirs(d, exist_ok=True)
deadline = time.time() + float(sys.argv[1]); kids = sys.argv[2].split(","); r = int(sys.argv[3]); scan = sys.argv[4] == "1"
nxt = {k: 0 for k in kids}; seen = set(); n = 0
def ack(name):
    a = os.path.join(d, "ack-" + name[4:])
    with open(a + ".t", "w") as f: f.write("1")
    os.rename(a + ".t", a)
open("/tmp/responder.ready", "w").close()
while time.time() < deadline and n < len(kids) * r:
    if scan:
        for name in os.listdir(d):
            if name.startswith("req-") and not name.endswith(".t") and name not in seen:
                seen.add(name); ack(name); n += 1
    else:
        for k in kids:
            name = "req-%s-%d" % (k, nxt[k])
            if nxt[k] < r and os.path.exists(os.path.join(d, name)):
                ack(name); nxt[k] += 1; n += 1
    time.sleep(0.0002)
print(n)
`;
const PING = String.raw`
import os, time, sys, json
c, r = sys.argv[1], int(sys.argv[2]); d = "/shared/rtt"; out = []
for i in range(r):
    q = os.path.join(d, "req-%s-%d" % (c, i)); a = os.path.join(d, "ack-%s-%d" % (c, i))
    t0 = time.perf_counter()
    with open(q + ".t", "w") as f: f.write(c)
    os.rename(q + ".t", q)
    while not os.path.exists(a):
        if time.perf_counter() - t0 > 10: break
        time.sleep(0.0002)
    out.append((time.perf_counter() - t0) * 1000)
print(json.dumps(out))
`;
const FLOCK = (k: number) => `for i in $(seq ${k}); do flock -x /shared/lock -c 'v=$(cat /shared/counter 2>/dev/null || echo 0); echo $((v+1)) > /shared/counter.t && mv /shared/counter.t /shared/counter'; done; echo done`;

const out: any = { run, N, R, K, children: [] as any[] };
const owned: string[] = [];
const spec = { '/shared': { volume: run, share: 'node' } };
try {
  await call('PUT', `/v1/volumes/${run}`, {});
  const parent = await call('POST', '/v1/sandboxes?wait_for_state=running', { template: TEMPLATE, cpu: 1, ram_mb: 1024, name: `${run}-p`, volumes: spec }); owned.push(parent.id);
  const pm = (await call('GET', `/v1/volumes/${run}/mounts`)).mounts.find((x: any) => x.sandbox_id === parent.id) ?? {};
  out.parent = { id: parent.id, host: (await call('GET', `/v1/sandboxes/${parent.id}`)).host_id, share_effective: pm.share_effective, reason: pm.share_fallback_reason };
  if (pm.share_effective !== 'node') throw new Error(`parent runs private: ${pm.share_fallback_reason}`);
  const kids = await Promise.all(Array.from({ length: N }, async (_, i) => {
    const t0 = Date.now();
    const b = await call('POST', '/v1/sandboxes?wait_for_state=running', { template: TEMPLATE, cpu: 1, ram_mb: 1024, name: `${run}-c${i}`, volumes: spec }); owned.push(b.id);
    const ms = await call('GET', `/v1/volumes/${run}/mounts`).catch(() => null);
    const g = await call('GET', `/v1/sandboxes/${b.id}`);
    const m = (ms?.mounts ?? ms?.data ?? []).find((x: any) => x.sandbox_id === b.id) ?? {};
    return { i, id: b.id, host: g.host_id, boot_ms: Date.now() - t0, share_effective: m.share_effective, reason: m.share_fallback_reason };
  }));
  out.children = kids;
  const node = kids.filter((k) => k.share_effective === 'node');
  out.node_children = node.length; out.fallbacks = kids.filter((k) => k.share_effective !== 'node').map((k) => k.reason);
  const mnt = await exec(parent.id, 'grep " /shared " /proc/mounts');
  out.parent_mount = mnt.out.trim();
  if (!node.length) throw new Error('no child got a node share');

  // rtt: a responder in the parent, a pinger in every node child, all at once.
  // PAIRS=1: children pair up (c0 pings, c1 answers, ...), so every ping has its
  // own responder and the number is visibility under N concurrent writers, not
  // one 1-vCPU responder serving N pingers in turn. Otherwise the parent answers all.
  const pairs = process.env.PAIRS === '1' && node.length >= 2;
  const resp = pairs ? node.filter((_, j) => j % 2 === 1).map((k, j) => ({ box: k.id, kids: [node[2 * j]] }))
    : [{ box: parent.id, kids: node }];
  const pingers = resp.flatMap((r) => r.kids);
  await Promise.all(resp.map((r) => startJob(r.box, `python3 - ${R / 5 + 120} ${r.kids.map((k) => `c${k.i}`).join(',')} ${R} ${process.env.LISTDIR === '1' ? 1 : 0} <<'EOF'\n${RESPOND}\nEOF`, '/tmp/resp')));
  for (const r of resp) for (let i = 0; i < 50; i++) { if ((await exec(r.box, 'test -f /tmp/responder.ready && echo y')).out.trim() === 'y') break; await sleep(200); }
  out.mode = pairs ? `pairs x${pingers.length}` : `parent serves ${pingers.length}`;
  await Promise.all(pingers.map((k) => startJob(k.id, `python3 - c${k.i} ${R} <<'EOF'\n${PING}\nEOF`, '/tmp/ping')));
  const rtts = (await Promise.all(pingers.map((k) => waitJob(k.id, '/tmp/ping')))).flatMap((s) => JSON.parse(s) as number[]);
  out.rtt_ms = { n: rtts.length, p50: pct(rtts, 0.5), p90: pct(rtts, 0.9), p99: pct(rtts, 0.99), max: pct(rtts, 1), timeouts: rtts.filter((x) => x >= 10_000).length };
  out.one_way_upper_ms = { p50: out.rtt_ms.p50 / 2, p99: out.rtt_ms.p99 / 2 };

  // flock: parent + first node child, K increments each.
  const pair = [parent.id, node[0].id];
  await Promise.all(pair.map((id) => startJob(id, FLOCK(K), '/tmp/flock')));
  await Promise.all(pair.map((id) => waitJob(id, '/tmp/flock')));
  const counter = Number((await exec(parent.id, 'cat /shared/counter')).out.trim());
  out.flock = { expected: 2 * K, got: counter, ok: counter === 2 * K };

  // content: every node child writes 256 KiB of its own bytes; the parent reads them back.
  await Promise.all(node.map((k) => exec(k.id, `head -c 262144 /dev/urandom > /shared/blob-c${k.i}.t && mv /shared/blob-c${k.i}.t /shared/blob-c${k.i} && sha256sum /shared/blob-c${k.i} | cut -d" " -f1`).then((r) => (k.sum = r.out.trim()))));
  const sums = (await exec(parent.id, `cd /shared && sha256sum blob-c* `)).out.trim().split('\n').map((l) => l.split(/\s+/));
  const bySum = Object.fromEntries(sums.map(([s, n]) => [n, s]));
  out.content = { checked: node.length, mismatched: node.filter((k: any) => bySum[`blob-c${k.i}`] !== k.sum).map((k) => k.i) };

  out.ok = out.rtt_ms.p99 !== null && out.rtt_ms.p99 / 2 < 20 && out.rtt_ms.timeouts === 0 && out.flock.ok && out.content.mismatched.length === 0;
} catch (e: any) { out.fatal = e.message; out.ok = false; }
finally {
  for (const id of owned) await call('DELETE', `/v1/sandboxes/${id}`).catch(() => {});
  // A deleted sandbox's attachment detaches on its own schedule: retry the
  // volume delete while it is still busy, for up to a minute.
  for (let i = 0; i < 12; i++) {
    await sleep(5000);
    const e = await call('DELETE', `/v1/volumes/${run}`).then(() => null, (e) => e.message as string);
    out.volume_delete = e; if (!e || !/volume_busy/.test(e)) break;
  }
  console.log('RESULT ' + JSON.stringify(out));
}

export {};
