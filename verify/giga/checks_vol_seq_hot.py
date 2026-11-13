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
# and a rename) every 50 ms; each version starts "seq=<n> ".
WRITER = r"""
import os, sys, time
kind, p, n, gap = sys.argv[1], sys.argv[2], int(sys.argv[3]), float(sys.argv[4]) / 1000
def body(i): return (b"seq=%010d " % i).ljust(4095, b"x") + b"\n"
t = time.time()
for i in range(1, n + 1):
    if kind == "overwrite":
        with open(p, "r+b") as f: f.write(body(i))
    else:
        with open(p + ".tmp", "wb") as f: f.write(body(i))
        os.rename(p + ".tmp", p)
    t += gap
    time.sleep(max(0, t - time.time()))
open(p + ".done", "w").close()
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


@check("volume.node_share_hot_file_crosses_hosts", "volume", kind="correctness", cost="heavy")
def node_share_hot_file_crosses_hosts(ctx):
    """A sandbox rewrites one 4 KiB file every 50 ms for 10 s (in place, then through a temp
    file and a rename) on a node-shared volume; a sandbox on another host reading the same path
    sees at least half of the versions while the writes go on, never waits more than 1.5 s for
    the next one, never reads a partial version, and holds the last version once they stop."""
    with _VOL:
        vols = Vols(ctx)
        try:
            _, made = vols.make("seq-hot")
            spec = {"volume": made["id"], "share": "node", "share_fallback": "private"}
            a, _ = ctx.create(volumes={MOUNT: spec})
            b, _ = ctx.create()
            code, body, _ = ctx.req("POST", f"/v1/sandboxes/{b}/volumes/{urllib.parse.quote(MOUNT, safe='')}", spec, timeout=150)
            if code not in (200, 201):
                raise Fail(f"hot attach of {MOUNT} on the reader -> {code}: {str(body)[:200]}")
            for sid in (a, b):
                g.until(lambda: (mount_of(ctx, sid, MOUNT) or {}).get("state") == "mounted", 120, 1, f"{sid} {MOUNT} mounted")
                if (mount_of(ctx, sid, MOUNT) or {}).get("share_effective") != "node":
                    raise Skip(f"node share is not on for this org on {ctx.t.name}: {mount_of(ctx, sid, MOUNT)}")
            ha, hb = _host_of(ctx, a), _host_of(ctx, b)
            if not ha or not hb or ha == hb:
                raise Skip(f"needs the writer and the reader on two hosts (admin read: {ha}, {hb})")
            _put_script(ctx, a, "/tmp/w.py", WRITER)
            _put_script(ctx, b, "/tmp/r.py", READER)
            n = BURST_S * 1000 // GAP_MS
            bad = []
            for kind in ("overwrite", "rename"):
                p = f"{MOUNT}/hot-{kind}"
                ctx.exec(a, f"python3 -c 'open(\"{p}\",\"wb\").write((b\"seq=%010d \" % 0).ljust(4095, b\"x\") + b\"\\n\")'")
                g.until(lambda: ctx.exec(b, f"head -c 14 {p} 2>/dev/null || true", check_rc=False)[0].startswith("seq="), 60, 0.5,
                        f"{p} on the reader")
                out = f"/tmp/r-{kind}.json"
                ctx.exec(b, f"nohup python3 /tmp/r.py {p} {n} {BURST_S + 8} {out} >/dev/null 2>&1 &")
                ctx.exec(a, f"nohup python3 /tmp/w.py {kind} {p} {n} {GAP_MS} >/dev/null 2>&1 &")
                res = g.until(lambda: json.loads(ctx.exec(b, f"cat {out} 2>/dev/null || true", check_rc=False)[0] or "null"),
                              BURST_S + 30, 1, f"the reader's result for {kind}")
                ctx.note(f"{kind}: {json.dumps(res)}")
                ctx.time(f"hot_{kind}_max_gap_ms", (res.get("max_gap_s") or BURST_S) * 1000)
                if res.get("last") != n:
                    bad.append(f"{kind}: the reader ends at version {res.get('last')}, not the last one ({n})")
                if res.get("seen", 0) < n // 2:
                    bad.append(f"{kind}: the reader saw {res.get('seen')} of {n} versions while they were written")
                if (res.get("max_gap_s") or BURST_S) > 1.5:
                    bad.append(f"{kind}: {res.get('max_gap_s')} s between two new versions on the reader")
                if (res.get("errors") or {}).get("torn"):
                    bad.append(f"{kind}: {res['errors']['torn']} reads of a partial version")
            if bad:
                raise Fail("; ".join(bad))
        finally:
            vols.cleanup()
