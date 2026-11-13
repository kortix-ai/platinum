"""A node-share reader never gets ESTALE from open() of a file another sandbox keeps renaming over."""
import json

import gutil as g
from checks_deep_volumes import _VOL, Vols, mount_of
from core import Fail, Skip, check

MOUNT = "/shared"

# The writer: a new version renamed over one path every 20 ms for 10 s.
WRITER = r"""
import os, sys, time
p = sys.argv[1]
for i in range(500):
    with open(p + ".tmp", "wb") as f: f.write(b"version %06d\n" % i)
    os.rename(p + ".tmp", p)
    time.sleep(0.02)
"""

# The reader: open (which fstats), read, for 10 s; counts the errors by errno.
READER = r"""
import json, sys, time
p, out = sys.argv[1], sys.argv[2]
n, errs, bad = 0, {}, 0
end = time.time() + 10
while time.time() < end:
    try:
        with open(p, "rb") as f: b = f.read()
        if not (b.startswith(b"version ") and len(b) == 15): bad += 1
    except FileNotFoundError: pass
    except OSError as e: errs[str(e.errno)] = errs.get(str(e.errno), 0) + 1
    n += 1
json.dump({"opens": n, "errors": errs, "partial": bad}, open(out, "w"))
"""


@check("volume.node_share_replaced_file_never_estale", "volume", kind="correctness", cost="heavy")
def node_share_replaced_file_never_estale(ctx):
    """One sandbox renames a new version over a node-shared file every 20 ms for 10 s; another
    sandbox sharing the volume opens and reads it in a loop: no open() fails with ESTALE (116)
    or anything else, and every read is a whole version."""
    with _VOL:
        vols = Vols(ctx)
        try:
            _, made = vols.make("replaced")
            spec = {"volume": made["id"], "share": "node", "share_fallback": "private"}
            a, _ = ctx.create(volumes={MOUNT: spec})
            b, _ = ctx.create(volumes={MOUNT: spec})
            for sid in (a, b):
                g.until(lambda: (mount_of(ctx, sid, MOUNT) or {}).get("state") == "mounted", 120, 1, f"{sid} {MOUNT} mounted")
                if (mount_of(ctx, sid, MOUNT) or {}).get("share_effective") != "node":
                    raise Skip(f"node share is not on for this org on {ctx.t.name}")
            ctx.exec(a, f"cat > /tmp/w.py <<'PYEOF'\n{WRITER}\nPYEOF")
            ctx.exec(b, f"cat > /tmp/r.py <<'PYEOF'\n{READER}\nPYEOF")
            p = f"{MOUNT}/replaced"
            ctx.exec(a, f"printf 'version 000000\\n' > {p}")
            ctx.exec(b, f"nohup python3 /tmp/r.py {p} /tmp/r.json >/dev/null 2>&1 &")
            ctx.exec(a, f"nohup python3 /tmp/w.py {p} >/dev/null 2>&1 &")
            res = g.until(lambda: json.loads(ctx.exec(b, "cat /tmp/r.json 2>/dev/null || true", check_rc=False)[0] or "null"),
                          40, 1, "the reader's result")
            ctx.note(json.dumps(res))
            if res.get("errors") or res.get("partial"):
                raise Fail(f"of {res.get('opens')} opens: errors by errno {res.get('errors')}, {res.get('partial')} partial reads")
        finally:
            vols.cleanup()
