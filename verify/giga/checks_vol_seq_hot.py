"""A file one sandbox keeps rewriting reaches a node-share reader on another host while it changes."""
import json
import urllib.parse

import gutil as g
from checks_deep_volumes import _VOL, Vols, mount_of
from checks_load_cp import _host_of
from core import Fail, Skip, check

MOUNT = "/shared"
BURST_S = 10
GAP_MS = 50

# The writer: the same 4 KiB file rewritten in place (or through a temp file
# and a rename) every 50 ms; each version starts "seq=<n> ". It reports, on
# its own clock, the longest time between two of its writes: a pause of the
# writer itself (its guest frozen for a commit, a slow write) is not the
# stream's to answer for.
WRITER = r"""
import json, os, sys, time
kind, p, n, gap = sys.argv[1], sys.argv[2], int(sys.argv[3]), float(sys.argv[4]) / 1000
def body(i): return (b"seq=%010d " % i).ljust(4095, b"x") + b"\n"
t = time.time()
done, worst = None, 0.0
for i in range(1, n + 1):
    if kind == "overwrite":
        with open(p, "r+b") as f: f.write(body(i))
    else:
        with open(p + ".tmp", "wb") as f: f.write(body(i))
        os.rename(p + ".tmp", p)
    now = time.time()
    if done is not None: worst = max(worst, now - done)
    done = now
    t += gap
    time.sleep(max(0, t - time.time()))
open(p + ".done", "w").close()
json.dump({"max_gap_s": worst}, open(sys.argv[5], "w"))
"""

# The reader, on the other host: polls the file every millisecond for the
# burst and reports, on its own clock only, how many versions it saw and
# the longest wait between two new ones while the writer still wrote.
READER = r"""
import json, os, sys, time
p, n, limit = sys.argv[1], int(sys.argv[2]), float(sys.argv[3])
last, seen, firsts, errs = -1, 0, [], {}
end = time.time() + limit
while time.time() < end and last < n:
    try:
        with open(p, "rb") as f: b = f.read()
        s = int(b[4:14]) if b.startswith(b"seq=") and len(b) == 4096 and b.endswith(b"\n") else -2
    except OSError as e:
        errs[e.errno] = errs.get(e.errno, 0) + 1; s = None
    if s == -2: errs["torn"] = errs.get("torn", 0) + 1
    elif s is not None and s > last:
        last = s; seen += 1; firsts.append(time.time())
    time.sleep(0.001)
gaps = [b - a for a, b in zip(firsts, firsts[1:])]
json.dump({"last": last, "seen": seen, "max_gap_s": max(gaps) if gaps else None, "errors": errs}, open(sys.argv[4], "w"))
"""


def _put_script(ctx, sid, path, text):
    ctx.exec(sid, f"cat > {path} <<'PYEOF'\n{text}\nPYEOF")


def _start(ctx, sid, cmd):
    code, body, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/processes", {"cmd": cmd}, timeout=60)
    if code not in (200, 201):
        raise Fail(f"start {cmd[1]} in {sid} -> {code}: {str(body)[:160]}")


PLACE_TRIES = 4


def _reader_on_another_host(ctx, a):
    """A sandbox on a host other than a's. Create has no host pin, so a reader that lands on a's
    host is deleted and made again, PLACE_TRIES times at most; then the check fails with where
    each one landed (it never skips: a lane with two hosts must run it)."""
    ha = _host_of(ctx, a)
    if not ha:
        raise Fail(f"the writer {a}'s host is unreadable (the check reads it with the admin token)")
    landed = []
    for _ in range(PLACE_TRIES):
        b, _ = ctx.create()
        hb = _host_of(ctx, b)
        if hb and hb != ha:
            return b
        landed.append(hb)
        ctx.delete(b)
    raise Fail(f"the writer is on {ha}; {PLACE_TRIES} readers landed on {landed}, never on another host")


@check("volume.node_share_hot_file_crosses_hosts", "volume", kind="correctness", cost="heavy")
def node_share_hot_file_crosses_hosts(ctx):
    """A sandbox rewrites one 4 KiB file every 50 ms for 10 s (in place, then through a temp
    file and a rename) on a node-shared volume; a sandbox on another host reading the same path
    keeps following it while the writes go on (never waits more than 1.5 s for the next version
    beyond the writer's own longest pause between two writes), never reads a partial version, and
    holds the last version once they stop. Before, the reader stopped at the writer's first
    linked commit for tens of seconds. How many of the versions the reader sees depends on how
    the replicas exchange changes (one stream per write, or a batch per round), so it is recorded,
    not asserted."""
    with _VOL:
        vols = Vols(ctx)
        try:
            _, made = vols.make("seq-hot")
            spec = {"volume": made["id"], "share": "node", "share_fallback": "private"}
            a, _ = ctx.create(volumes={MOUNT: spec})
            b = _reader_on_another_host(ctx, a)
            code, body, _ = ctx.req("POST", f"/v1/sandboxes/{b}/volumes/{urllib.parse.quote(MOUNT, safe='')}", spec, timeout=150)
            if code not in (200, 201):
                raise Fail(f"hot attach of {MOUNT} on the reader -> {code}: {str(body)[:200]}")
            for sid in (a, b):
                g.until(lambda: (mount_of(ctx, sid, MOUNT) or {}).get("state") == "mounted", 120, 1, f"{sid} {MOUNT} mounted")
                if (mount_of(ctx, sid, MOUNT) or {}).get("share_effective") != "node":
                    raise Skip(f"node share is not on for this org on {ctx.t.name}: {mount_of(ctx, sid, MOUNT)}")
            _put_script(ctx, a, "/tmp/w.py", WRITER)
            _put_script(ctx, b, "/tmp/r.py", READER)
            n = BURST_S * 1000 // GAP_MS
            bad = []
            for kind in ("overwrite", "rename"):
                p = f"{MOUNT}/hot-{kind}"
                ctx.exec(a, f"python3 -c 'open(\"{p}\",\"wb\").write((b\"seq=%010d \" % 0).ljust(4095, b\"x\") + b\"\\n\")'")
                g.until(lambda: ctx.exec(b, f"head -c 14 {p} 2>/dev/null || true", check_rc=False)[0].startswith("seq="), 60, 0.5,
                        f"{p} on the reader")
                out, wout = f"/tmp/r-{kind}.json", f"/tmp/w-{kind}.json"
                # Managed processes: an exec's children end when the exec returns, so a
                # `nohup ... &` loop inside one never runs.
                _start(ctx, b, ["python3", "/tmp/r.py", p, str(n), str(BURST_S + 8), out])
                _start(ctx, a, ["python3", "/tmp/w.py", kind, p, str(n), str(GAP_MS), wout])
                res = g.until(lambda: json.loads(ctx.exec(b, f"cat {out} 2>/dev/null || true", check_rc=False)[0] or "null"),
                              BURST_S + 30, 1, f"the reader's result for {kind}")
                wres = g.until(lambda: json.loads(ctx.exec(a, f"cat {wout} 2>/dev/null || true", check_rc=False)[0] or "null"),
                               30, 1, f"the writer's result for {kind}")
                ctx.note(f"{kind}: reader {json.dumps(res)}, writer {json.dumps(wres)}")
                gap_s = res.get("max_gap_s") or BURST_S
                wgap_s = wres.get("max_gap_s") or 0.0
                ctx.time(f"hot_{kind}_max_gap_ms", gap_s * 1000)
                ctx.time(f"hot_{kind}_writer_max_gap_ms", wgap_s * 1000)
                ctx.metric(f"hot_{kind}_versions_seen", res.get("seen"))
                ctx.metric(f"hot_{kind}_last_version", res.get("last"))
                ctx.metric(f"hot_{kind}_read_errors", res.get("errors") or {})
                if res.get("last") != n:
                    bad.append(f"{kind}: the reader ends at version {res.get('last')}, not the last one ({n})")
                if gap_s > wgap_s + 1.5:
                    bad.append(f"{kind}: {gap_s:.3f} s between two new versions on the reader, "
                               f"the writer's longest pause {wgap_s:.3f} s")
                if (res.get("errors") or {}).get("torn"):
                    bad.append(f"{kind}: {res['errors']['torn']} reads of a partial version")
            if bad:
                raise Fail("; ".join(bad))
        finally:
            vols.cleanup()
