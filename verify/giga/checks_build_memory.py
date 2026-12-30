"""What one template build may hold in memory (hosts/host-agent build_memory.go): a quarter of the host's, at most 32 GiB.

A build that needs more is ended whole, the owner reads how much a build may use, and it is not tried again. The build
beside it goes on, or has its turn after it on a host that builds one at a time. Before, a build could take the memory of
the sandboxes on its host.
"""
import io
import re
import tarfile

import gutil as g
from checks_deep_template import drop_template, presign, upload_presigned, wait_template
from core import Fail, Skip, check

SAID = re.compile(r"the build needed more memory than the (\d+) GiB a build may use")
NOT_ENDED, NO_ROOM = "giga: not ended at", "giga: no room at"

# Takes 64 MiB at a time and says how much it holds. Where nothing ends it, it stops by itself 1 GiB past the limit this
# host has to have, or before that when the host has less than a tenth of its memory left. Then it gives all of it back
# and ends well: a step that failed would be tried again, and take it all again.
# On a host that builds in VMs (checks_build_vm.py) it has a VM's memory to itself, and that is the limit. Pages that are
# all alike go into the VM's compressed swap, so it can hold some more than that.
HOG = f'''import glob, time
def mem(name):
    return next(int(l.split()[1]) for l in open("/proc/meminfo") if l.startswith(name + ":")) / (1 << 20)
total, held = mem("MemTotal"), []
own_vm = any("pt-build-out" in open(p).read() for p in glob.glob("/sys/block/vd*/serial"))
most = 2 * int(total) if own_vm else min(32, max(1, int(total) // 4)) + 1
print("giga: start", int(time.time()), flush=True)
while True:
    gib = len(held) / 16
    if gib >= most or not own_vm and mem("MemAvailable") < total / 10:
        print("{NOT_ENDED}" if gib >= most else "{NO_ROOM}", gib, "GiB", flush=True)
        break
    if len(held) % 16 == 0:
        print("giga: holds", int(gib), "GiB", flush=True)
    held.append(b"1" * (64 << 20))
    time.sleep(0.05)
'''
BESIDE_S = 60
BESIDE = f"RUN echo giga: start $(date +%s) && sleep {BESIDE_S} && echo giga: end $(date +%s)\n"


def _build(ctx, what, step, files=()):
    # The run's id goes first: a host without the limit keeps the layer of a step that ended well, and would not run it again.
    step = f"RUN echo {ctx.run_id}\n{step}"
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w:gz") as t:
        for name, text in (("Dockerfile", "FROM docker.io/library/python:3.12-slim\n" + step), *files):
            info = tarfile.TarInfo(name)
            info.size = len(text.encode())
            t.addfile(info, io.BytesIO(text.encode()))
    key, url = presign(ctx)
    upload_presigned(ctx, url, raw.getvalue())
    code, b, _ = ctx.req("POST", "/v1/templates/from-build", {"name": f"giga-mem-{what}-{ctx.run_id.lower()}"[:64],
                                                              "context_s3_key": key, "size_mb": 1024}, timeout=120)
    if code not in (200, 201, 202) or not (b or {}).get("id"):
        raise Fail(f"from-build ({what}) -> HTTP {code}: {str(b)[:200]}")
    return b["id"]


def _log(ctx, tid):
    code, t, _ = ctx.req("GET", f"/v1/templates/{tid}")
    if code != 200 or not isinstance(t, dict):
        raise Fail(f"GET /v1/templates/{tid} -> HTTP {code}: {str(t)[:160]}")
    return str(t.get("buildLogs") or "")


def _line(text, log):
    return log[log.index(text):].split("\n")[0]


def _at(word, log):
    m = re.findall(rf"^.*giga: {word} (\d+)", log, re.M)
    return int(m[-1]) if m else None


def _retries(ctx):
    """The times a host was given a build again that had ended with the sentence, or None without an operator's key."""
    try:
        admin = g.admin_token(ctx)
    except Skip:
        return None
    code, b, _ = ctx.req("GET", "/internal/admin/events?kind=build_retry&since_hours=1&limit=200", timeout=30,
                         headers={"Authorization": f"Bearer {admin}"})
    rows = b.get("events") if isinstance(b, dict) else b
    if code != 200 or not isinstance(rows, list):
        raise Fail(f"GET /internal/admin/events -> HTTP {code}: {str(b)[:160]}")
    return {e["id"] for e in rows if SAID.search(str((e.get("context") or {}).get("reason")))}


@check("template.build_memory", "template", kind="correctness", cost="heavy", serial=True, needs=("fleet",))
def build_memory(ctx):
    """A build whose step takes memory without end fails with "the build needed more memory than the N GiB a build may
    use" and is not tried again; a small build that runs at the same time becomes ready."""
    before = _retries(ctx)
    built = []
    try:
        built.append(_build(ctx, "beside", BESIDE))
        built.append(_build(ctx, "hog", "COPY hog.py /hog.py\nRUN python3 /hog.py\n", [("hog.py", HOG)]))
        beside, hog = built
        state = wait_template(ctx, hog, 900)
        log = _log(ctx, hog)
        if NO_ROOM in log:
            raise Skip(f"the build's host has too little free memory to reach the limit: {_line(NO_ROOM, log)}")
        said = SAID.search(log)
        ctx.metric("build_memory_ended_with_reason", int(state == "failed" and said is not None))
        if NOT_ENDED in log:
            raise Fail(f"nothing ended the build, which held 1 GiB more than its host has to allow: {_line(NOT_ENDED, log)}")
        if state != "failed" or not said:
            raise Fail(f"the build ended {state} without the reason: {log[-300:]}")
        ctx.metric("build_memory_limit_gib", int(said.group(1)))
        ctx.metric("build_memory_held_gib", _at("holds", log))

        state = wait_template(ctx, beside, 900)
        small = _log(ctx, beside)
        ctx.metric("build_memory_beside_ready", int(state == "ready"))
        if state != "ready":
            raise Fail(f"the small build beside it ended {state}: {small[-300:]}")
        start, first, last = _at("start", log), _at("start", small), _at("end", small)
        if None not in (start, first, last):
            ctx.metric("build_memory_side_by_side", int(first <= start <= last))

        after = _retries(ctx)
        if after is None:
            ctx.note("no operator's key on this target: whether the build was tried again was not read")
        else:
            again = len(after - (before or set()))
            ctx.metric("build_memory_retries", again)
            if again:
                raise Fail(f"the build was tried again {again} times")
    finally:
        for tid in built:
            code, t, _ = ctx.req("GET", f"/v1/templates/{tid}")
            if code == 200 and (t or {}).get("state") not in ("ready", "failed"):
                ctx.req("POST", f"/v1/templates/{tid}/cancel", {})
            drop_template(ctx, tid)
