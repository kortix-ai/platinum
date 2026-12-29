"""Shared volumes (type "sharedfs") across hosts: sandboxes on different hosts mounting one
volume see each other's writes live, agree on a tree written concurrently, agree on the winner
of a same-file race, keep the files across a stop and start, never count against the private
mount cap, and how fast it all is.

Every check here SKIPS, with the reason, where no host serves shared volumes (a create answers
503 sharedfs_unavailable: the CI lane's hosts have no PT_SHAREDFS_METAD) or fewer than two do.
History (commit, tag, restore, fork) and the refusals (a mount pull and the upload protocol
answer 422 sharedfs_unsupported) are volume.deep.shared_volume_default_live_files_and_mounts.

Cross-host placement: create has no host pin for a tenant, and the scheduler ranks a host by the
depth of its command queue before the RAM lottery (apps/api/src/scheduler.ts hostInFlightDepth),
so while a host runs a backup or two every create goes to its peer, for minutes (the release
gate failed small_fsyncs_read_back on 1fa9ae80b and same_file_race on d41fa8081: 7 creates over
240 s, every one on the peer). A sandbox that lands on the wrong host is therefore MOVED to the
host that needs it, with the operator token the checks already read placement with (_move:
stop, POST /v1/sandboxes/:id/migrate, start). Without that token, or once a move is refused,
it is deleted and made again: the retries are spread over PLACE_WAIT_S, at most PLACE_TRIES per
wanted sandbox, the pauses doubling up to 60 s.
The checks run over every host that serves shared volumes, up to meta.shared_hosts_max (4):
on a fleet of 3+ hosts they cover 3+ hosts with no change.
"""
from __future__ import annotations

import concurrent.futures as cf
import json
import time
import uuid

import gutil as g
from checks_deep_volumes import _VOL, Vols, mount_of, wait_mounted
from checks_load_cp import _host_of, admin_req, admin_token
from core import Fail, Skip, check, clock

MNT = "/mnt/s"
PLACE_TRIES = 10
PLACE_WAIT_S = 240
# A stopped sandbox's snapshot reaches S3 ~30 s after the stop, and migrate refuses to move it
# until then ("no usable cross-host snapshot"): that refusal is retried for this long.
MOVE_WAIT_S = 180
MOVE_POLL_S = 5.0
FILES_PER_SANDBOX = 250
RACE_ROUNDS = 30
SEQ_MIB = 256


# ----------------------------------------------------------------------------- helpers

def _sfs_hosts(ctx):
    """Ready hosts that serve shared volumes (heartbeat sharedfsV >= 1), by id. Needs the admin
    token: without it the placement of a sandbox cannot be read, and the check skips."""
    hs = admin_req(ctx, "GET", "/internal/admin/hosts.json")
    if not isinstance(hs, list):
        raise Skip(f"needs the admin token of {ctx.t.name} to read where sandboxes land ({str(hs)[:120]})")
    out = []
    for h in hs:
        md = h.get("metadata") or {}
        try:
            v = int(md.get("sharedfsV") or 0)
        except (TypeError, ValueError):
            v = 0
        if h.get("state") == "ready" and v >= 1:
            out.append(h["id"])
    return sorted(out)


def _need_hosts(ctx, n=2):
    hs = _sfs_hosts(ctx)
    if len(hs) < n:
        raise Skip(f"needs {n} hosts serving shared volumes; {ctx.t.name} has {len(hs)} ({', '.join(hs) or 'none'})")
    return hs[: max(n, int(ctx.t.meta.get("shared_hosts_max") or 4))]


def _volume(ctx, vols, tag):
    """A new shared volume, or Skip where no host serves them."""
    name = f"giga-sfs-{tag}-{uuid.uuid4().hex[:8]}"
    t0 = clock()
    code, b, _ = ctx.req("POST", "/v1/volumes", {"name": name, "type": "sharedfs"}, retry_503=False)
    if code == 503 and "sharedfs_unavailable" in str(b):
        raise Skip(f"no host on {ctx.t.name} serves shared volumes: {str(b)[:160]}")
    if code == 404:
        raise Skip(f"volumes are not enabled for this org on {ctx.t.name}")
    if code != 201 or not isinstance(b, dict) or b.get("type") != "sharedfs":
        raise Fail(f"create shared volume {name} -> {code}: {str(b)[:160]}")
    ctx.time("shared_volume_create", (clock() - t0) * 1000)
    vols.names.append(b.get("id") or name)
    return b.get("id") or name


def _migrate(ctx, tok, sid, host):
    """The operator's POST /v1/sandboxes/:id/migrate of a stopped sandbox onto host: (status, body)."""
    code, b = g.raw(ctx, "POST", f"/v1/sandboxes/{sid}/migrate", auth=False, timeout=300,
                    data=json.dumps({"target_host_id": host, "keep_stopped": True}).encode(),
                    headers={"Authorization": f"Bearer {tok}", "Content-Type": "application/json"})
    body = g.jbody(b)
    return code, body if body is not None else (b or b"")[:200]


def _move(ctx, tok, sid, host):
    """Moves a sandbox that landed on another host onto host, as an operator moves one: stop it,
    migrate it there (its stop snapshot goes through S3 to the target host), start it, and read
    where it runs. True once it runs on host. False, with a note, when a step is refused or it
    starts anywhere else: the caller deletes it and creates again.
    Not /start?host=<id>&move=1: that pin is read only for a sandbox whose root disk is a volume
    (apps/api/src/api/sandboxes.ts startRootVolumeSandbox), and these boot from the template, so
    on Dev 2026-12-07 it answered 200 running and left the sandbox on its own host."""
    t0, end = clock(), time.monotonic() + MOVE_WAIT_S
    try:
        g.stop(ctx, sid)
        while True:
            code, b = _migrate(ctx, tok, sid, host)
            if code == 200:
                break
            if code == 409 and "cross-host snapshot" in str(b) and time.monotonic() < end:
                time.sleep(MOVE_POLL_S)
                continue
            ctx.note(f"move of {sid} to {host} refused, recreating instead: HTTP {code}: {str(b)[:160]}")
            return False
        g.start(ctx, sid)
    except Fail as e:
        ctx.note(f"move of {sid} to {host} failed, recreating instead: {str(e)[:200]}")
        return False
    on = _host_of(ctx, sid)
    if on != host:
        ctx.note(f"{sid} was migrated to {host} but started on {on}, recreating instead")
        return False
    ctx.note(f"moved {sid} to {host} in {clock() - t0:.1f} s")
    return True


def _place(ctx, hosts, per_host, **create):
    """{host: [sid, ...]} with per_host sandboxes on each host. A sandbox that lands on a host
    that does not need it is moved to the one that does (_move) with the target's operator token;
    without one, or once a move is refused, it is deleted and made again (the module docstring)."""
    want = {h: per_host for h in hosts}
    got = {h: [] for h in hosts}
    pins = ctx.t.meta.get("host_templates") or {}
    tok = admin_token(ctx)
    landed = []
    for h in hosts:
        tries, end, pause = 0, time.monotonic() + PLACE_WAIT_S, 5.0
        while want[h] > 0:
            if tries >= PLACE_TRIES * per_host or (tries and time.monotonic() >= end):
                raise Fail(f"could not place {per_host} sandbox(es) on {h} in {tries} tries over "
                           f"{PLACE_WAIT_S - max(0, round(end - time.monotonic()))} s; they landed on {landed[-8:]}")
            tries += 1
            sid, _ = ctx.create(template=pins.get(h), **create)
            on = _host_of(ctx, sid)
            landed.append(on)
            if on in want and want[on] > 0:
                got[on].append(sid)
                want[on] -= 1
                continue
            if tok and on:
                if _move(ctx, tok, sid, h):
                    got[h].append(sid)
                    want[h] -= 1
                    continue
                # One failed move ends moving for this placement (a refusal is refused again, and
                # each try can cost minutes), and the recreates get their whole window, as before.
                tok, end = None, time.monotonic() + PLACE_WAIT_S
            ctx.delete(sid)
            if want[h] > 0:
                # h is ranked behind its peer (a deeper command queue): give it time to drain
                time.sleep(max(0.0, min(pause, end - time.monotonic())))
                pause = min(pause * 2, 60.0)
    return got


def _attach(ctx, sid, vol, path=MNT):
    t0 = clock()
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/volumes/_", {"volume": vol, "mount_path": path}, timeout=90)
    if code not in (201, 202) or not (b or {}).get("id"):
        raise Fail(f"attach {vol} at {path} on {sid} -> {code}: {str(b)[:160]}")
    wait_mounted(ctx, sid, b["id"], timeout=120)
    ctx.time("shared_attach_to_mounted", (clock() - t0) * 1000)
    return b["id"]


def _py(body):
    return "python3 - <<'PYEOF'\n" + body + "\nPYEOF"


def _num(ctx, sid, body, timeout_ms=300000):
    out, _, _ = ctx.exec(sid, _py(body), timeout_ms=timeout_ms)
    try:
        return float(out.strip().split()[0])
    except (ValueError, IndexError):
        raise Fail(f"{sid}: expected a number, got {out[:160]!r}")


def _pmap(fn, xs):
    with cf.ThreadPoolExecutor(max(1, len(xs))) as p:
        return list(p.map(fn, xs))


def _spread(ctx, vols, tag, per_host=1, min_hosts=2):
    """A shared volume mounted at MNT in per_host sandboxes on each serving host: (vol, [(sid, host)])."""
    hosts = _need_hosts(ctx, min_hosts)
    v = _volume(ctx, vols, tag)
    got = _place(ctx, hosts, per_host)
    sbs = [(s, h) for h in hosts for s in got[h]]
    _pmap(lambda sh: _attach(ctx, sh[0], v), sbs)
    ctx.metric("shared_hosts", len(hosts))
    return v, sbs


def _run(ctx, fn):
    with _VOL:
        vols = Vols(ctx)
        try:
            return fn(vols)
        finally:
            vols.cleanup()


POLL = """import os,sys,time
p, want, limit = sys.argv[1], sys.argv[2], float(sys.argv[3])
t = time.time()
while time.time() - t < limit:
    try:
        if open(p).read().strip() == want:
            print(round((time.time() - t) * 1000, 1)); sys.exit(0)
    except OSError:
        pass
    time.sleep(0.005)
print(-1)"""


# ----------------------------------------------------------------------------- checks

@check("volume.shared.cross_host_visibility", "volume", cost="heavy", serial=True, needs=("fleet",))
def cross_host_visibility(ctx):
    """One shared volume, one sandbox on each host that serves shared volumes (2 or more, up to
    meta.shared_hosts_max). Each sandbox in turn writes a file; every sandbox on another host must
    read exactly those bytes within 10 s, with no commit or pull. Metrics: shared_visible_wait_ms
    (the reader's own wait, from its first open, worst over every pair) and shared_visible_ms (the
    checker's clock, from the writer's exec returning to the reader seeing it: an upper bound that
    includes one exec round trip)."""
    def body(vols):
        v, sbs = _spread(ctx, vols, "vis")
        _pmap(lambda sh: ctx.exec(sh[0], f"cat > /tmp/poll.py <<'PYEOF'\n{POLL}\nPYEOF"), sbs)
        bad, waits, walls = [], [], []
        for w, hw in sbs:
            tag = f"from-{w[-6:]}-{time.time_ns()}"
            ctx.exec(w, f"echo {tag} > {MNT}/vis-{w[-6:]}.txt")
            t_ack = clock()

            def read(rh):
                r, hr = rh
                out, _, _ = ctx.exec(r, f"python3 /tmp/poll.py {MNT}/vis-{w[-6:]}.txt {tag} 10", timeout_ms=30000)
                return r, hr, float(out.strip() or -1), (clock() - t_ack) * 1000
            for r, hr, wait, wall in _pmap(read, [(s, h) for s, h in sbs if h != hw]):
                if wait < 0:
                    bad.append(f"a write on {hw} never reached the sandbox on {hr} in 10 s")
                else:
                    waits.append(wait)
                    walls.append(wall)
                    ctx.time("shared_visible_ms", wall)
        if bad:
            raise Fail("; ".join(bad))
        ctx.metric("shared_visible_wait_ms", max(waits))
        ctx.metric("shared_visible_ms", round(max(walls), 1))
        ctx.metric("shared_visible_pairs", len(waits))
    _run(ctx, body)


TREE = (f"cd {MNT}/cw && ls | wc -l && find . -type f | sort | xargs sha256sum | sha256sum | cut -c1-16")


@check("volume.shared.concurrent_files_tree_hash", "volume", cost="heavy", serial=True, needs=("fleet",))
def concurrent_files_tree_hash(ctx):
    """Four sandboxes spread over the hosts (two per host on a 2-host fleet) each write 250 files
    of distinct sizes into one folder of a shared volume at the same time. Afterwards every
    sandbox lists exactly 1000 files and computes the same hash over all of them (names and
    bytes). Metric: shared_concurrent_1000_files_ms."""
    def body(vols):
        hosts = _need_hosts(ctx, 2)
        per = max(1, -(-4 // len(hosts)))
        v = _volume(ctx, vols, "tree")
        got = _place(ctx, hosts, per)
        sbs = [(s, h) for h in hosts for s in got[h]][:max(4, len(hosts))]
        _pmap(lambda sh: _attach(ctx, sh[0], v), sbs)
        n = FILES_PER_SANDBOX * len(sbs)
        ctx.exec(sbs[0][0], f"mkdir -p {MNT}/cw")
        t0 = clock()
        _pmap(lambda sh: ctx.exec(sh[0], f"cd {MNT}/cw && for i in $(seq 1 {FILES_PER_SANDBOX}); do "
                                         f"head -c $((4096+i*13)) /dev/urandom > {sh[0][-6:]}-$i; done", timeout_ms=300000), sbs)
        ctx.metric(f"shared_concurrent_{n}_files_ms", round((clock() - t0) * 1000))

        def agree():
            seen = {s: tuple(ctx.exec(s, TREE, timeout_ms=120000)[0].split()) for s, _ in sbs}
            vals = set(seen.values())
            return seen if len(vals) == 1 and next(iter(vals))[0] == str(n) else None
        end, seen = time.time() + 30, None
        while time.time() < end and not seen:
            seen = agree()
            if not seen:
                time.sleep(2)
        if not seen:
            last = {f"{s[-6:]}@{h}": ctx.exec(s, TREE, timeout_ms=120000)[0].split() for s, h in sbs}
            raise Fail(f"after 30 s the sandboxes do not agree on {n} files and one tree hash: {last}")
        ctx.note(f"{len(sbs)} sandboxes on {len(hosts)} hosts agree: {n} files, tree hash {next(iter(seen.values()))[1]}")
    _run(ctx, body)


RACE = """import sys
tag = sys.argv[1].encode()
for _ in range(int(sys.argv[2])):
    with open('{m}/race.bin', 'wb') as f:
        f.write(tag * 5000)
""".replace("{m}", MNT)
RACE_READ = """d = open('{m}/race.bin', 'rb').read()
print(len(d), len({d[i:i+6] for i in range(0, len(d), 6)}), d[:6].decode())""".replace("{m}", MNT)


@check("volume.shared.same_file_race", "volume", cost="heavy", serial=True, needs=("fleet",))
def same_file_race(ctx):
    """Four sandboxes spread over the hosts each rewrite the same 30000-byte file 30 times at
    once, every version one writer's 6-byte tag repeated. Once they stop, every sandbox reads
    the same file: 30000 bytes, one tag throughout (one writer won whole; no mix of two versions,
    no short or zero-filled file)."""
    def body(vols):
        hosts = _need_hosts(ctx, 2)
        per = max(1, -(-4 // len(hosts)))
        v = _volume(ctx, vols, "race")
        got = _place(ctx, hosts, per)
        sbs = [(s, h) for h in hosts for s in got[h]][:max(4, len(hosts))]
        _pmap(lambda sh: _attach(ctx, sh[0], v), sbs)
        for s, _ in sbs:
            ctx.exec(s, f"cat > /tmp/race.py <<'PYEOF'\n{RACE}\nPYEOF")
        t0 = clock()
        _pmap(lambda sh: ctx.exec(sh[0], f"python3 /tmp/race.py {sh[0][-6:]} {RACE_ROUNDS}", timeout_ms=300000), sbs)
        ctx.time("shared_race_writes", (clock() - t0) * 1000)
        end, res = time.time() + 30, None
        while time.time() < end:
            res = {f"{s[-6:]}@{h}": ctx.exec(s, _py(RACE_READ))[0].split() for s, h in sbs}
            vals = {tuple(x) for x in res.values()}
            if len(vals) == 1:
                ln, distinct, winner = next(iter(vals))
                if ln == "30000" and distinct == "1":
                    ctx.note(f"{len(sbs)} writers on {len(hosts)} hosts: {winner} won whole")
                    return
                raise Fail(f"every sandbox reads the same file, but it is torn: {ln} bytes, {distinct} distinct tags")
            time.sleep(2)
        raise Fail(f"after 30 s the sandboxes read different files: {res}")
    _run(ctx, body)


@check("volume.shared.persists_stop_start", "volume", cost="heavy", serial=True, needs=("fleet",))
def persists_stop_start(ctx):
    """A sandbox on each host writes a file (and syncs), is stopped and started again; after the
    start it reads its own file and the other hosts' files from the shared volume, and a sandbox
    that stayed running sees every one of them. Metrics: shared_stop_ms, shared_start_to_read_ms."""
    def body(vols):
        v, sbs = _spread(ctx, vols, "persist")
        keep, _ = ctx.create()
        _attach(ctx, keep, v)
        names = []
        for s, h in sbs:
            ctx.exec(s, f"echo persist-{s[-6:]} > {MNT}/persist-{s[-6:]}.txt && sync")
            names.append(f"persist-{s[-6:]}")
        for s, h in sbs:
            t0 = clock()
            code, b, _ = ctx.req("POST", f"/v1/sandboxes/{s}/stop", {}, timeout=180)
            if code not in (200, 202):
                raise Fail(f"stop {s} -> {code}: {str(b)[:160]}")
            ctx.wait_state(s, {"stopped"}, timeout=300)
            ctx.time("shared_stop_ms", (clock() - t0) * 1000)
            t0 = clock()
            code, b, _ = ctx.req("POST", f"/v1/sandboxes/{s}/start", {}, timeout=180)
            if code not in (200, 202):
                raise Fail(f"start {s} -> {code}: {str(b)[:160]}")
            ctx.wait_state(s, {"running"}, timeout=300)
            end, out = time.time() + 120, ""
            while time.time() < end:
                out, rc, _ = ctx.exec(s, f"cat {MNT}/persist-*.txt 2>/dev/null | sort", check_rc=False)
                if all(n in out for n in names):
                    break
                time.sleep(1)
            else:
                raise Fail(f"{s} (was on {h}) after a stop and start reads {out.strip()!r} from the shared volume, not {names}")
            ctx.time("shared_start_to_read_ms", (clock() - t0) * 1000)
        out, _, _ = ctx.exec(keep, f"cat {MNT}/persist-*.txt | sort")
        if not all(n in out for n in names):
            raise Fail(f"the sandbox that kept running reads {out.strip()!r}, not {names}")
        ctx.metric("shared_stop_ms", max(ctx.timings.get("shared_stop_ms") or [0]))
        ctx.metric("shared_start_to_read_ms", max(ctx.timings.get("shared_start_to_read_ms") or [0]))
    _run(ctx, body)


@check("volume.shared.private_cap_ignores_shared", "volume", cost="heavy", serial=True, needs=("fleet",))
def private_cap_ignores_shared(ctx):
    """The private mount cap (limits max_mounts_per_sandbox: block volumes, which run as disks)
    does not count shared mounts: a sandbox created with the cap's number of block volumes AND
    two shared volumes runs with all of them mounted; one more block volume is refused 403
    quota_exceeded (limit "mounts"); one more shared volume still mounts."""
    def body(vols):
        _need_hosts(ctx, 1)
        code, lim, _ = ctx.req("GET", "/v1/volumes/limits")
        cap = int((lim or {}).get("max_mounts_per_sandbox") or 0) if code == 200 else 0
        if cap <= 0:
            raise Fail(f"GET /v1/volumes/limits -> {code}: no max_mounts_per_sandbox ({str(lim)[:160]})")
        shared = [_volume(ctx, vols, f"cap{i}") for i in range(3)]
        blocks = [vols.make(f"sfs-cap-blk{i}", type="block")[1].get("id") for i in range(cap + 1)]
        spec = {f"/b{i}": {"volume": b} for i, b in enumerate(blocks[:cap])}
        spec.update({f"/s{i}": {"volume": s} for i, s in enumerate(shared[:2])})
        sid, _ = ctx.create(volumes=spec)
        bad = []
        for path in spec:
            m = mount_of(ctx, sid, path)
            if not m:
                bad.append(f"no mount row at {path}")
                continue
            try:
                wait_mounted(ctx, sid, m["id"], timeout=180)
            except Fail as e:
                bad.append(str(e))
        code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/volumes/_", {"volume": blocks[cap], "mount_path": "/bx"}, retry_503=False)
        if code != 403 or (b or {}).get("code") != "quota_exceeded":
            bad.append(f"block mount {cap + 1} -> {code} {str(b)[:160]}, want 403 quota_exceeded")
        try:
            _attach(ctx, sid, shared[2], "/sx")
        except Fail as e:
            bad.append(f"a third shared mount beside {cap} block ones: {e}")
        if bad:
            raise Fail("; ".join(bad))
        ctx.metric("private_mount_cap", cap)
    _run(ctx, body)


WRITE = """import os,time
bs=[os.urandom(1<<20) for i in range({n})]
t=time.time();f=open('{m}/big.bin','wb')
for b in bs: f.write(b)
f.flush();os.fsync(f.fileno());f.close()
print(round({n}/(time.time()-t),1))"""
READ = """import time
t=time.time();f=open('{m}/big.bin','rb');n=0
while True:
  b=f.read(1<<20)
  if not b: break
  n+=len(b)
assert n=={n}<<20, n
print(round(n/1048576/(time.time()-t),1))"""
CREATE = """import os,time,threading
def W(k):
  d='{m}/c{w}/d%d'%k
  os.makedirs(d,exist_ok=True)
  for i in range({per}):
    f=open('%s/f%d'%(d,i),'w');f.write('x'*100);f.close()
ts=[threading.Thread(target=W,args=(k,)) for k in range({w})];t=time.time()
[x.start() for x in ts];[x.join() for x in ts]
print(round({w}*{per}/(time.time()-t)))"""
DROP = "sync; echo 3 > /proc/sys/vm/drop_caches 2>/dev/null; "


@check("volume.shared.throughput", "volume", kind="perf", cost="heavy", serial=True, needs=("fleet",))
def throughput(ctx):
    """Speed of a shared volume, writer on one host, reader on another (2 vCPU each): sequential
    write of 256 MiB with an fsync, read back cold on the same host and cold on the other, and
    small-file creates (100 bytes each) from 1 and 16 writers. Metrics: shared_seq_write_mibps,
    shared_seq_read_same_host_mibps, shared_seq_read_other_host_mibps, shared_create_1w_per_s,
    shared_create_16w_per_s."""
    def body(vols):
        hosts = _need_hosts(ctx, 2)[:2]
        v = _volume(ctx, vols, "tput")
        got = _place(ctx, hosts, 1, shape=(2, 2048, 10))
        w, r = got[hosts[0]][0], got[hosts[1]][0]
        _pmap(lambda s: _attach(ctx, s, v), [w, r])
        f = lambda s, **k: s.format(m=MNT, n=SEQ_MIB, **k)
        ctx.metric("shared_seq_write_mibps", _num(ctx, w, f(WRITE)))
        out, _, _ = ctx.exec(w, DROP + _py(f(READ)), timeout_ms=300000)
        ctx.metric("shared_seq_read_same_host_mibps", float(out.strip().split()[-1]))
        out, _, _ = ctx.exec(r, DROP + _py(f(READ)), timeout_ms=300000)
        ctx.metric("shared_seq_read_other_host_mibps", float(out.strip().split()[-1]))
        ctx.metric("shared_create_1w_per_s", _num(ctx, w, f(CREATE, w=1, per=1000)))
        ctx.metric("shared_create_16w_per_s", _num(ctx, w, f(CREATE, w=16, per=125)))
    _run(ctx, body)


@check("volume.shared.format2_files_round_trip", "volume", cost="light")
def format2_files_round_trip(ctx):
    """A shared volume stores file contents in volume format 2, in its org's store beside the block
    volumes' (hosts/sharedfs/internal/metad/orgstore.go): files of 1 byte, one chunk and several
    chunks (with a tail and a zero run) written through the files API read back byte for byte, and
    the same bytes written to a block volume of the org read back the same."""
    from checks_deep_volumes import get, put
    import hashlib, os
    vols = Vols(ctx)
    try:
        v = _volume(ctx, vols, "f2")
        name, blk = vols.make("f2blk", type="block")
        big = os.urandom((2 << 20) + 300_000) + bytes(200_000) + os.urandom(150_000)
        files = {"/one.bin": b"x", "/chunk.bin": os.urandom(1 << 20), "/big/multi.bin": big}
        for p, data in files.items():
            code, b, _ = put(ctx, v, p, data, mkdirs="true")
            if code not in (200, 201):
                raise Fail(f"shared PUT {p} -> {code}: {str(b)[:160]}")
        code, b, _ = put(ctx, blk.get("id") or name, "/multi.bin", big)
        if code not in (200, 201):
            raise Fail(f"block PUT -> {code}: {str(b)[:160]}")
        for p, data in files.items():
            code, body, _ = get(ctx, v, p)
            if code != 200 or hashlib.sha256(body).digest() != hashlib.sha256(data).digest():
                raise Fail(f"shared GET {p} -> {code}, {len(body or b'')} bytes, not the {len(data)} written")
        code, body, _ = get(ctx, blk.get("id") or name, "/multi.bin")
        if code != 200 or body != big:
            raise Fail(f"block GET -> {code}, {len(body or b'')} bytes")
    finally:
        vols.cleanup()


@check("volume.shared.chunked_files_round_trip", "volume", kind="correctness", cost="light")
def chunked_files_round_trip(ctx):
    """Files of one chunk and of several (a tail and a zero run between random runs) written
    through a shared volume's files API go through metad's chunk store, and with it the copy to a
    paired metad when it runs with -peer (hosts/sharedfs/internal/metad/pair.go); each reads back
    byte for byte, overwritten whole the new bytes read back, and the listing names every size."""
    from checks_deep_volumes import get, put
    import hashlib, os
    vols = Vols(ctx)
    try:
        v = _volume(ctx, vols, "chunks")
        files = {
            "/one.bin": os.urandom(1 << 20),
            "/d/multi.bin": os.urandom((3 << 20) + 123_457) + bytes(300_000) + os.urandom(200_000),
        }
        for rnd in range(2):
            for p, data in files.items():
                code, b, _ = put(ctx, v, p, data, mkdirs="true")
                if code not in (200, 201):
                    raise Fail(f"PUT {p} (round {rnd}) -> {code}: {str(b)[:160]}")
            for p, data in files.items():
                code, body, _ = get(ctx, v, p)
                if code != 200 or hashlib.sha256(body or b"").digest() != hashlib.sha256(data).digest():
                    raise Fail(f"GET {p} (round {rnd}) -> {code}, {len(body or b'')} bytes, not the {len(data)} written")
            files = {p: os.urandom(len(d)) for p, d in files.items()}
        code, ls, _ = ctx.req("GET", f"/v1/volumes/{v}/files?path=/&recursive=true")
        sizes = {e.get("path"): e.get("size") for e in (ls or {}).get("entries", [])} if code == 200 else {}
        for p, d in files.items():
            if sizes.get(p) != len(d):
                raise Fail(f"listing -> {code}: {p} size {sizes.get(p)!r}, want {len(d)}")
    finally:
        vols.cleanup()


@check("volume.shared.put_past_request_cap_reads_back", "volume", kind="correctness", cost="heavy", needs=("fleet",))
def put_past_request_cap_reads_back(ctx):
    """A shared volume takes a 200 MB file as one files-API PUT (past the 128 MiB request-body cap
    every other route keeps): 201, and a GET reads back the same length and sha256. Before, the
    server's 128 MiB body cap refused it with a bare 413."""
    from checks_deep_volumes import get, put
    import hashlib, os
    vols = Vols(ctx)
    try:
        v = _volume(ctx, vols, "bigput")
        data = os.urandom(200 * 1000 * 1000)
        t0 = clock()
        code, b, _ = put(ctx, v, "/big.bin", data)
        ctx.time("shared_put_200mb", (clock() - t0) * 1000)
        if code != 201 or (b or {}).get("size") != len(data):
            raise Fail(f"shared PUT of {len(data)} bytes -> {code}: {str(b)[:200]}")
        t0 = clock()
        code, body, h = get(ctx, v, "/big.bin")
        ctx.time("shared_get_200mb", (clock() - t0) * 1000)
        if code != 200 or len(body or b"") != len(data) or hashlib.sha256(body).digest() != hashlib.sha256(data).digest():
            raise Fail(f"shared GET -> {code}, {len(body or b'')} bytes, not the {len(data)} written")
    finally:
        vols.cleanup()


XTREE = """import os
r='{m}/xt'
for d in range(4):
  os.makedirs(f'{{r}}/d{{d}}',exist_ok=True)
  for i in range(100):
    open(f'{{r}}/d{{d}}/f{{i}}','w').write(str(i))
os.setxattr(f'{{r}}/d2/f7','user.k',b'v')
print(400)"""
XLIST = """import os,json,time
t=time.time();n=0;tagged={{}}
for dp,ds,fs in os.walk('{m}/xt'):
  for f in fs:
    p=os.path.join(dp,f);os.lstat(p);n+=1
    ks=os.listxattr(p)
    if ks: tagged[p[len('{m}/xt/'):]]={{k:os.getxattr(p,k).decode() for k in ks}}
print(json.dumps({{'n':n,'ms':round((time.time()-t)*1000,1),'tagged':tagged}}))"""
XWAIT = """import os,sys,time
p,want,t='{m}/xt/d0/f3',sys.argv[1],time.time()
while time.time()-t<10:
  if ','.join(sorted(os.listxattr(p)))==want: print(round((time.time()-t)*1000,1));sys.exit(0)
  time.sleep(0.01)
print(-1)"""
XRM = """import shutil,time
t=time.time();shutil.rmtree('{m}/xt');print(round(time.time()-t,3))"""
XGONE = """import os,time
t=time.time()
while time.time()-t<10:
  if not os.path.exists('{m}/xt'): print(round((time.time()-t)*1000,1));break
  time.sleep(0.01)
else: print(-1)"""


@check("volume.shared.xattrs_listing_and_cross_host_rm", "volume", kind="correctness", cost="heavy", serial=True, needs=("fleet",))
def xattrs_listing_and_cross_host_rm(ctx):
    """`ls -l` and `rm -rf` across hosts. A sandbox on one host writes 400 files in 4 folders and sets
    one xattr. A sandbox on another host walks the tree listing every file's xattrs: it must see 400
    files and exactly that one xattr. An xattr the writer then sets on a file the reader already
    listed as having none must show on the reader within 10 s, and its removal too. The reader then
    removes the writer's tree, and the writer must see it gone within 10 s. Metrics:
    shared_ls_xattrs_400_ms, shared_cross_host_rm_files_per_s."""
    import json as _json

    def body(vols):
        v, sbs = _spread(ctx, vols, "xattr")
        (w, hw), (r, hr) = sbs[0], next(sh for sh in sbs if sh[1] != sbs[0][1])
        _num(ctx, w, XTREE.format(m=MNT))
        end = time.time() + 10
        while True:  # the writer's tree reaches the other host within ms; give it 10 s
            out, _, _ = ctx.exec(r, _py(XLIST.format(m=MNT)), timeout_ms=300000)
            try:
                res = _json.loads(out.strip().splitlines()[-1])
            except (ValueError, IndexError):
                raise Fail(f"xattr walk on {hr}: {out[:160]!r}")
            if res["n"] == 400 or time.time() > end:
                break
            time.sleep(1)
        if res["n"] != 400 or res["tagged"] != {"d2/f7": {"user.k": "v"}}:
            raise Fail(f"walk on {hr} of the tree written on {hw}: {res['n']} files, xattrs {str(res['tagged'])[:160]} "
                       f"(want 400 files, only d2/f7 user.k=v)")
        ctx.metric("shared_ls_xattrs_400_ms", res["ms"])
        ctx.exec(r, f"cat > /tmp/xwait.py <<'PYEOF'\n{XWAIT.format(m=MNT)}\nPYEOF")
        for label, op, want in (("set", "os.setxattr('{m}/xt/d0/f3','user.new',b'1')", "user.new"),
                                ("remove", "os.removexattr('{m}/xt/d0/f3','user.new')", "")):
            ctx.exec(w, _py("import os\n" + op.format(m=MNT)))
            out, _, _ = ctx.exec(r, f"python3 /tmp/xwait.py '{want}'", timeout_ms=30000)
            try:
                ms = float(out.strip().split()[-1])
            except (ValueError, IndexError):
                raise Fail(f"xattr wait on {hr}: {out[:160]!r}")
            if ms < 0:
                raise Fail(f"an xattr {label} on {hw} did not show on {hr} in 10 s")
        secs = _num(ctx, r, XRM.format(m=MNT), timeout_ms=300000)
        ctx.metric("shared_cross_host_rm_files_per_s", round(400 / max(secs, 0.001)))
        if _num(ctx, w, XGONE.format(m=MNT), timeout_ms=30000) < 0:
            raise Fail(f"the tree {hr} removed is still there on {hw} after 10 s")
    _run(ctx, body)


DIRECT = """import mmap,os,random,threading,time,hashlib,json
p='{m}/direct.bin'; size=8<<20
src=bytes(random.getrandbits(8) for _ in range(4096))*(size//4096)
src=bytearray(src)
for i in range(0,size,4096): src[i:i+8]=i.to_bytes(8,'little')
src=bytes(src)
buf=mmap.mmap(-1,1<<20)
fd=os.open(p,os.O_WRONLY|os.O_CREAT|os.O_TRUNC|os.O_DIRECT,0o644)
for off in range(0,size,1<<20):
  buf.seek(0);buf.write(src[off:off+(1<<20)]);os.pwrite(fd,buf,off)
os.fsync(fd);os.close(fd)
fd=os.open(p,os.O_RDONLY|os.O_DIRECT)
big=mmap.mmap(-1,size);n=os.preadv(fd,[big],0)
whole=n==size and hashlib.sha256(big).digest()==hashlib.sha256(src).digest()
bad=[];done=[0];lock=threading.Lock()
def rd(k):
  b=mmap.mmap(-1,4096);r=random.Random(k)
  for _ in range(250):
    off=r.randrange(size//4096)*4096
    if os.preadv(fd,[b],off)!=4096 or b[:]!=src[off:off+4096]:
      with lock: bad.append(off)
    with lock: done[0]+=1
t=time.time();ts=[threading.Thread(target=rd,args=(k,)) for k in range(16)]
[x.start() for x in ts];[x.join() for x in ts]
el=time.time()-t;os.close(fd)
print(json.dumps({{'whole':whole,'bad':len(bad),'n':done[0],'iops':round(done[0]/el)}}))"""


@check("volume.shared.direct_io_parallel_reads_back", "volume", kind="correctness", cost="heavy", needs=("fleet",))
def direct_io_parallel_reads_back(ctx):
    """Direct I/O on a shared volume in a sandbox: 8 MiB written with O_DIRECT in 1 MiB writes and
    fsynced reads back whole with one 8 MiB O_DIRECT read, and 16 threads of 4 KiB O_DIRECT reads
    at random offsets (4000 in all) each get the bytes written there. The guest mount negotiates
    asynchronous direct I/O and, with a current relay, 1 MiB transfers (nodefs FeatureBigIO): this
    is what a database or fio sees. Metric: shared_direct_4k_16t_iops."""
    import json

    def body(vols):
        hosts = _need_hosts(ctx, 1)[:1]
        v = _volume(ctx, vols, "dio")
        sid = _place(ctx, hosts, 1, shape=(2, 2048, 10))[hosts[0]][0]
        _attach(ctx, sid, v)
        out, _, _ = ctx.exec(sid, _py(DIRECT.format(m=MNT)), timeout_ms=300000)
        try:
            r = json.loads(out.strip().splitlines()[-1])
        except (ValueError, IndexError):
            raise Fail(f"{sid}: direct I/O script printed {out[-300:]!r}")
        if not r.get("whole") or r.get("bad") or r.get("n") != 4000:
            raise Fail(f"direct I/O on a shared volume read back wrong bytes: {r}")
        ctx.metric("shared_direct_4k_16t_iops", float(r["iops"]))
    _run(ctx, body)


FSYNC_WRITE = """import hashlib, os, random, statistics, time
p = "{m}/fsync/db.dat"
os.makedirs(os.path.dirname(p), exist_ok=True)
fd = os.open(p, os.O_RDWR | os.O_CREAT | os.O_TRUNC, 0o644)
rng = random.Random({seed})
page = lambda: rng.getrandbits(4096 * 8).to_bytes(4096, "little")   # Random.randbytes is 3.9+: the lane's guest is older
buf = bytearray()
lat = []
def put(off, b):
    global buf
    if off + len(b) > len(buf):
        buf += bytes(off + len(b) - len(buf))
    buf[off:off + len(b)] = b
    t = time.perf_counter()
    os.pwrite(fd, b, off)
    os.fsync(fd)
    lat.append((time.perf_counter() - t) * 1000)
for i in range({appends}):                      # a log: each record appended, then fsync
    put(i * 4096, page())
for i in range({pages}):                        # a database: pages rewritten in place, then fsync
    put(rng.randrange(len(buf) // 4096) * 4096, page())
os.close(fd)
print(round(statistics.median(lat), 3), len(buf), hashlib.sha256(bytes(buf)).hexdigest())"""

FSYNC_READ = """import hashlib, sys, time
p, size, want = sys.argv[1], int(sys.argv[2]), sys.argv[3]
t, got = time.time(), ""
while time.time() - t < 10:
    try:
        b = open(p, "rb").read()
        got = hashlib.sha256(b).hexdigest()
        if len(b) == size and got == want:
            print("ok"); sys.exit(0)
    except OSError:
        pass
    time.sleep(0.05)
print("bad", got)"""


@check("volume.shared.small_fsyncs_read_back", "volume", kind="correctness", cost="heavy", serial=True, needs=("fleet",))
def small_fsyncs_read_back(ctx):
    """A writer on one host appends 4 KiB records with an fsync after each, then rewrites 4 KiB
    pages in place with an fsync after each (an fsync sends only the written ranges of a chunk,
    rebuilt and hash-checked by metad: wire2/delta.go). A sandbox on another host must read the
    exact bytes (sha256 over the whole file). Metric: shared_fsync_4k_p50_ms (the writer's
    write + fsync, median)."""
    def body(vols):
        hosts = _need_hosts(ctx, 2)[:2]
        v = _volume(ctx, vols, "fsync")
        got = _place(ctx, hosts, 1)
        w, r = got[hosts[0]][0], got[hosts[1]][0]
        _pmap(lambda s: _attach(ctx, s, v), [w, r])
        # 150 + 50 fsyncs, not 600 + 200: without exec long-stream (off on the lane, flags.exec_long_stream) the API cuts
        # a command at ~85 s whatever timeout_ms asks, and 800 fsyncs on a shared volume took ~75 s on an IDLE lane
        # (~94 ms each). Under the release gate's load the writer ran past the cut and came back exit -1 with no output
        # (gate on 1fa9ae80b, 2026-12-07 03:00). 200 samples still give the p50, and the timeout stays inside the cut so a
        # slow run reports as a timeout of its own.
        out, _, _ = ctx.exec(w, _py(FSYNC_WRITE.format(m=MNT, seed=time.time_ns() % 1000003, appends=150, pages=50)),
                             timeout_ms=80000)
        try:
            p50, size, sha = out.strip().split()[-3:]
            p50, size = float(p50), int(size)
        except ValueError:
            raise Fail(f"writer on {hosts[0]}: {out[:200]!r}")
        ctx.metric("shared_fsync_4k_p50_ms", p50)
        ctx.exec(r, f"cat > /tmp/fsread.py <<'PYEOF'\n{FSYNC_READ}\nPYEOF")
        res, _, _ = ctx.exec(r, f"python3 /tmp/fsread.py {MNT}/fsync/db.dat {size} {sha}", timeout_ms=60000)
        if res.strip() != "ok":
            raise Fail(f"the sandbox on {hosts[1]} read {res.strip()[:100]!r} for the {size}-byte file "
                       f"{hosts[0]} fsynced (sha256 {sha[:16]})")
    _run(ctx, body)


BULK_WRITE = """import hashlib, json, os, sys, time
m, big, med, n_med = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4])
os.makedirs(m + "/bulk/med", exist_ok=True)
def write(path, mib, fsync):
    h = hashlib.sha256()
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644)
    for _ in range(mib):
        b = os.urandom(1 << 20)  # unique and incompressible: no dedupe, no zstd shortcut
        h.update(b)
        os.write(fd, b)
    if fsync:
        os.fsync(fd)
    os.close(fd)
    return h.hexdigest()
t = time.time()
shas = {"big.bin": write(m + "/bulk/big.bin", big, True)}
big_s = time.time() - t
t = time.time()
for i in range(n_med):
    shas["med/f%03d" % i] = write(m + "/bulk/med/f%03d" % i, med, False)
med_s = time.time() - t
print(json.dumps({"big_mibps": round(big / big_s, 1), "med_files_s": round(n_med / med_s, 1), "shas": shas}))"""

BULK_READ = """import hashlib, json, sys
m, want = sys.argv[1], json.load(open(sys.argv[2]))
bad = []
for name, sha in sorted(want.items()):
    h = hashlib.sha256()
    with open(m + "/bulk/" + name, "rb") as f:
        while True:
            b = f.read(1 << 20)
            if not b:
                break
            h.update(b)
    if h.hexdigest() != sha:
        bad.append(name)
print(json.dumps({"bad": bad, "n": len(want)}))"""


# A file written in 4 KiB pieces (the guest joins them) and read back by its writer (from the guest's
# own pages), then again after another host changed one byte of it at the same size.
PIECES_WRITE = """import hashlib, json, os, sys, time
p, mib = sys.argv[1], int(sys.argv[2])
data = os.urandom(mib << 20)
t = time.time()
fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644)
for i in range(0, len(data), 4096):
    if os.write(fd, data[i:i + 4096]) != 4096:
        raise SystemExit("short write")
os.close(fd)
w = time.time() - t
t = time.time()
got = open(p, "rb").read()
r = time.time() - t
print(json.dumps({"sha": hashlib.sha256(data).hexdigest(), "own": hashlib.sha256(got).hexdigest(),
                  "write_mibps": round(mib / w, 1), "read_mibps": round(mib / r, 1)}))"""

PIECES_FLIP = """import hashlib, json, os, sys
p = sys.argv[1]
fd = os.open(p, os.O_RDWR)
before = hashlib.sha256(open(p, "rb").read()).hexdigest()
b = os.pread(fd, 1, 5000000)
os.pwrite(fd, bytes([b[0] ^ 255]), 5000000)
os.close(fd)
print(json.dumps({"before": before, "after": hashlib.sha256(open(p, "rb").read()).hexdigest()}))"""

PIECES_SEE = """import hashlib, sys, time
p, want, by = sys.argv[1], sys.argv[2], time.time() + 10
while hashlib.sha256(open(p, "rb").read()).hexdigest() != want:
    if time.time() > by:
        raise SystemExit("stale")
    time.sleep(0.05)
print("fresh")"""


def _pieces(ctx, w, r):
    def run(sbx, name, code, args):
        ctx.exec(sbx, f"cat > /tmp/{name}.py <<'PYEOF'\n{code}\nPYEOF")
        out, _, _ = ctx.exec(sbx, f"python3 /tmp/{name}.py {MNT}/pieces {args} 2>&1", timeout_ms=600000)
        return out.strip()

    def parsed(out, who):
        try:
            return json.loads(out.splitlines()[-1])
        except (ValueError, IndexError):
            raise Fail(f"{who}: {out[:200]!r}")
    res = parsed(run(w, "piecesw", PIECES_WRITE, "64"), "the writer of 4 KiB pieces")
    if res["own"] != res["sha"]:
        raise Fail("a file written in 4 KiB pieces reads back wrong in the sandbox that wrote it")
    ctx.metric("shared_4k_pieces_write_mibps", res["write_mibps"])
    ctx.metric("shared_own_file_read_mibps", res["read_mibps"])
    out = run(r, "piecess", PIECES_SEE, res["sha"])
    if out != "fresh":
        raise Fail(f"the other host does not read the 4 KiB pieces after the close: {out[:200]!r}")
    flip = parsed(run(r, "piecesf", PIECES_FLIP, ""), "the sandbox that changes one byte")
    out = run(w, "piecess", PIECES_SEE, flip["after"])
    if out != "fresh":
        raise Fail(f"the writer still reads its own old bytes 10 s after another host changed the file: {out[:200]!r}")


QUIET_OPENS = """import json, multiprocessing, os, sys, time
d = sys.argv[1]
def busy(i, until):
    fd, b, off = os.open(f"{d}/busy{i}", os.O_WRONLY | os.O_CREAT, 0o644), bytes(4096), 0
    while time.time() < until:
        os.pwrite(fd, b, off)
        off = (off + 4096) % (64 << 20)
    os.close(fd)
open(f"{d}/quiet", "w").write("quiet")
until = time.time() + 8
ps = [multiprocessing.Process(target=busy, args=(i, until)) for i in range(4)]
[p.start() for p in ps]
time.sleep(1)
took, end = [], time.time() + 5
while time.time() < end and len(took) < 500:
    t = time.time()
    os.close(os.open(f"{d}/quiet", os.O_RDONLY))
    took.append(time.time() - t)
[p.join() for p in ps]
took.sort()
print(json.dumps({"n": len(took), "p50_ms": round(took[len(took) // 2] * 1e3, 3),
                  "failed": [p.exitcode for p in ps if p.exitcode]}))"""


def _quiet(ctx, w):
    """Programs that keep writing other files do not hold up the open of one."""
    ctx.exec(w, f"cat > /tmp/quiet.py <<'PYEOF'\n{QUIET_OPENS}\nPYEOF")
    out, _, _ = ctx.exec(w, f"python3 /tmp/quiet.py {MNT} 2>&1", timeout_ms=120000)
    try:
        res = json.loads(out.strip().splitlines()[-1])
    except (ValueError, IndexError):
        raise Fail(f"opening a file while others are written: {out[:200]!r}")
    if res["failed"]:
        raise Fail(f"a writer failed while another file was opened: {res}")
    ctx.metric("shared_open_beside_writers_p50_ms", res["p50_ms"])
    if res["p50_ms"] > 250:
        raise Fail(f"opening a file took {res['p50_ms']} ms at the median while 4 programs wrote other files")


@check("volume.shared.bulk_writes_read_back", "volume", kind="correctness", cost="heavy", serial=True, needs=("fleet",))
def bulk_writes_read_back(ctx):
    """A writer on one host writes a 512 MiB file (1 MiB writes of unique random bytes, one fsync)
    and 64 files of 4 MiB (each published at close); a sandbox on another host must read every
    byte back (sha256 per file). Each file is a run of whole chunks, PUT through the chunk path a
    metad pair streams to its peer and uploads once (hosts/sharedfs/internal/metad/pair.go).
    The writer then writes a file in 4 KiB pieces and reads it back, and reads it again after the
    other host changed one byte of it (_pieces). Last, four programs write files in 4 KiB pieces and
    the open of another file must not wait for them (_quiet).
    Metrics: shared_bulk_512m_write_mibps (write to the end of the fsync), shared_bulk_4m_files_per_s,
    shared_4k_pieces_write_mibps, shared_own_file_read_mibps and shared_open_beside_writers_p50_ms."""
    def body(vols):
        hosts = _need_hosts(ctx, 2)[:2]
        v = _volume(ctx, vols, "bulk")
        got = _place(ctx, hosts, 1, shape=(2, 2048, 10))
        w, r = got[hosts[0]][0], got[hosts[1]][0]
        _pmap(lambda s: _attach(ctx, s, v), [w, r])
        ctx.exec(w, f"cat > /tmp/bulkw.py <<'PYEOF'\n{BULK_WRITE}\nPYEOF")
        out, _, _ = ctx.exec(w, f"python3 /tmp/bulkw.py {MNT} 512 4 64", timeout_ms=600000)
        try:
            res = json.loads(out.strip().splitlines()[-1])
        except (ValueError, IndexError):
            raise Fail(f"writer on {hosts[0]}: {out[:200]!r}")
        ctx.metric("shared_bulk_512m_write_mibps", res["big_mibps"])
        ctx.metric("shared_bulk_4m_files_per_s", res["med_files_s"])
        ctx.exec(r, f"cat > /tmp/bulkr.py <<'PYEOF'\n{BULK_READ}\nPYEOF\ncat > /tmp/bulk.json <<'JEOF'\n{json.dumps(res['shas'])}\nJEOF")
        out, _, _ = ctx.exec(r, f"python3 /tmp/bulkr.py {MNT} /tmp/bulk.json", timeout_ms=600000)
        try:
            chk = json.loads(out.strip().splitlines()[-1])
        except (ValueError, IndexError):
            raise Fail(f"reader on {hosts[1]}: {out[:200]!r}")
        if chk["bad"] or chk["n"] != 65:
            raise Fail(f"the sandbox on {hosts[1]} read wrong bytes in {chk['bad'][:5]} of the {chk['n']} files "
                       f"{hosts[0]} wrote")
        _pieces(ctx, w, r)
        _quiet(ctx, w)
    _run(ctx, body)


SQLITE_WRITE = """import json, sqlite3, sys, time
db, who, secs = sys.argv[1], sys.argv[2], float(sys.argv[3])
c = sqlite3.connect(db, timeout=60, isolation_level=None)
c.execute("PRAGMA busy_timeout=60000")
c.execute("PRAGMA journal_mode=delete")
c.execute("PRAGMA synchronous=FULL")
c.execute("CREATE TABLE IF NOT EXISTS t(who TEXT, seq INT, pad BLOB, PRIMARY KEY(who, seq))")
n, lat, t0 = 0, [], time.time()
while time.time() - t0 < secs:
    s = time.perf_counter()
    while True:
        try:
            c.execute("BEGIN IMMEDIATE")
            c.execute("INSERT INTO t VALUES(?,?,randomblob(300))", (who, n + 1))
            c.execute("COMMIT")
            break
        except sqlite3.OperationalError:
            try:
                c.execute("ROLLBACK")
            except Exception:
                pass
            time.sleep(0.005)
    n += 1
    lat.append((time.perf_counter() - s) * 1000)
lat.sort()
print(json.dumps({"who": who, "n": n, "p50": lat[len(lat) // 2] if lat else 0}))
"""

SQLITE_CHECK = """import json, sqlite3, sys
c = sqlite3.connect(sys.argv[1], timeout=60)
ok = [r[0] for r in c.execute("PRAGMA integrity_check")]
bad = []
for kv in sys.argv[2].split(","):
    w, n = kv.split("=")
    rows = [r[0] for r in c.execute("SELECT seq FROM t WHERE who=? ORDER BY seq", (w,))]
    if rows[:int(n)] != list(range(1, int(n) + 1)):
        bad.append(w)
print(json.dumps({"integrity": ok[:3], "bad": bad}))
"""


@check("volume.shared.sqlite_two_hosts", "volume", kind="correctness", cost="heavy", serial=True, needs=("fleet",))
def sqlite_two_hosts(ctx):
    """Two sandboxes on different hosts commit to one SQLite database on a shared volume at once
    (journal_mode=delete, synchronous=FULL: POSIX locks decide who writes). Every commit a writer
    saw succeed must be in the database, read from both sandboxes, and PRAGMA integrity_check must
    say ok. Locks a lease holder serves itself (client2 dlocks.go) move to metad when the other
    host's lock recalls the lease. Metric: shared_sqlite_two_host_tx_s (commits per second, both
    writers together)."""
    def body(vols):
        hosts = _need_hosts(ctx, 2)[:2]
        v = _volume(ctx, vols, "sqlite")
        got = _place(ctx, hosts, 1)
        sb = [got[hosts[0]][0], got[hosts[1]][0]]
        _pmap(lambda s: _attach(ctx, s, v), sb)
        db = f"{MNT}/sqlite/db"
        for s in sb:
            ctx.exec(s, f"mkdir -p {MNT}/sqlite; cat > /tmp/sqw.py <<'PYEOF'\n{SQLITE_WRITE}\nPYEOF\n"
                        f"cat > /tmp/sqc.py <<'PYEOF'\n{SQLITE_CHECK}\nPYEOF")
        ctx.exec(sb[0], f"python3 /tmp/sqw.py {db} init 0.1", timeout_ms=60000)
        outs = _pmap(lambda i: ctx.exec(sb[i], f"python3 /tmp/sqw.py {db} w{i} 20", timeout_ms=180000)[0], [0, 1])
        try:
            res = [json.loads(o.strip().splitlines()[-1]) for o in outs]
        except (ValueError, IndexError):
            raise Fail(f"writers: {[o[:200] for o in outs]!r}")
        ctx.metric("shared_sqlite_two_host_tx_s", sum(r["n"] for r in res) / 20.0)
        expect = ",".join(f"{r['who']}={r['n']}" for r in res)
        for s, h in zip(sb, hosts):
            out, _, _ = ctx.exec(s, f"python3 /tmp/sqc.py {db} {expect}", timeout_ms=60000)
            try:
                chk = json.loads(out.strip().splitlines()[-1])
            except (ValueError, IndexError):
                raise Fail(f"check on {h}: {out[:200]!r}")
            if chk["integrity"] != ["ok"] or chk["bad"]:
                raise Fail(f"on {h}: integrity {chk['integrity']}, writers missing acked commits {chk['bad']} (expected {expect})")
    _run(ctx, body)


CRREAD = """import os,time
d = '{m}/cr'
os.makedirs(d, exist_ok=True)
for i in range(300):
    with open(f'{{d}}/f{{i}}', 'wb') as f: f.write(bytes([97 + i % 26]) * (100 + i))
time.sleep(0.05)
bad, t = 0, time.time()
for i in range(300):
    fd = os.open(f'{{d}}/f{{i}}', os.O_RDONLY)
    sz = os.fstat(fd).st_size
    b = os.read(fd, 1 << 16)
    os.close(fd)
    bad += sz != 100 + i or b != bytes([97 + i % 26]) * (100 + i)
print(bad, round((time.time() - t) * 1000, 1))"""

OWREAD = """import os,sys,time
p, want, t = '{m}/ow.txt', sys.argv[1], time.time()
while True:
    fd = os.open(p, os.O_RDONLY)
    sz = os.fstat(fd).st_size
    b = os.read(fd, 1 << 16).decode()
    os.close(fd)
    if sz != len(b) or not b.startswith('round-') or len(b) != int(b.split('-')[1].split(':')[0]):
        print('torn', sz, len(b), b[:40]); sys.exit(0)
    if b == want or time.time() - t > 10:
        print('ok' if b == want else 'stale', round((time.time() - t) * 1000, 1)); sys.exit(0)
    time.sleep(0.01)"""


@check("volume.shared.open_sees_current_attrs", "volume", kind="correctness", cost="heavy", needs=("fleet",))
def open_sees_current_attrs(ctx):
    """A sandbox's open of a shared-volume file gets the file's current size and bytes. 300 small
    files written then each opened, fstat'ed and read: every size and byte is the file's (an open
    may keep the attributes its lookup brought, hosts/host-agent/internal/nodefs/attr_linux.go).
    Then a file rewritten 12 times through the files API, with a different length each time, from
    outside the sandbox (no notification reaches its guest): each open's fstat size equals the
    bytes read, never torn, and the new version shows within 10 s. Metric:
    shared_small_open_read_300_ms."""
    from checks_deep_volumes import put

    def body(vols):
        _need_hosts(ctx, 1)
        v = _volume(ctx, vols, "attrs")
        sid, _ = ctx.create()
        try:
            _attach(ctx, sid, v)
            out, _, _ = ctx.exec(sid, _py(CRREAD.format(m=MNT)), timeout_ms=300000)
            try:
                bad, ms = out.strip().split()[:2]
            except ValueError:
                raise Fail(f"cold read: {out[:160]!r}")
            if int(bad) != 0:
                raise Fail(f"{bad} of 300 opens saw a size or bytes that are not the file's")
            ctx.metric("shared_small_open_read_300_ms", float(ms))
            ctx.exec(sid, f"cat > /tmp/owread.py <<'PYEOF'\n{OWREAD.format(m=MNT)}\nPYEOF")
            for i in range(12):
                n = 20 + 7 * i
                data = f"round-{n}:".ljust(n, "x")
                code, b, _ = put(ctx, v, "/ow.txt", data.encode())
                if code not in (200, 201):
                    raise Fail(f"PUT /ow.txt round {i} -> {code}: {str(b)[:160]}")
                out, _, _ = ctx.exec(sid, f"python3 /tmp/owread.py '{data}'", timeout_ms=30000)
                if not out.startswith("ok"):
                    raise Fail(f"round {i}: the sandbox's open of a file rewritten outside it saw {out.strip()[:160]!r}")
        finally:
            ctx.delete(sid)
    _run(ctx, body)
