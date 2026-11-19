"""Real user flows: end-to-end journeys the way agents and people actually use Platinum.

Each flow is one check that asserts the OUTCOME a user cares about (the server still
answers, the packages are still installed, the artifact is intact) and times every
step, so a regression shows which step of the journey got slower. They are heavy
(minutes, real egress) except `flow.agent_quick_session`, which is light enough for
the prod synthetic.

Flows that need a language runtime build (once per target) and then reuse a
template from a public image: `giga-flow-py` from python:3.12-slim.
"""
from __future__ import annotations

import gzip
import hashlib
import os
import random
import time

import gutil as g
from core import Fail, Skip, check, clock

FLOW_TEMPLATE = os.environ.get("GIGA_FLOW_TEMPLATE", "giga-flow-py")
FLOW_IMAGE = os.environ.get("GIGA_FLOW_IMAGE", "python:3.12-slim")


def _templates(ctx):
    code, b, _ = ctx.req("GET", "/v1/templates", timeout=30)
    if code != 200:
        raise Fail(f"GET /v1/templates -> {code}")
    return b if isinstance(b, list) else (b or {}).get("templates") or []


def ensure_template(ctx, name=FLOW_TEMPLATE, image=FLOW_IMAGE, size_mb=4096):
    """A ready template named `name`, or any ready template already built from `image`
    (dev's pt-base IS python:3.12-slim, and an org has a template quota), else built from
    `image` once and kept (building is a user flow of its own, timed as template_build)."""
    ready = [t for t in _templates(ctx) if t.get("state") == "ready"]
    for t in ready:
        if t.get("name") == name:
            return name
    # newest first (ids are ULIDs): an old build may carry a stale guest init
    for t in sorted(ready, key=lambda t: str(t.get("id")), reverse=True):
        if str(t.get("image") or "").endswith(image):
            return t.get("name")
    building = next((t for t in _templates(ctx) if t.get("name") == name and t.get("state") not in ("failed", "ready")), None)
    t0 = clock()
    if not building:
        code, b, _ = ctx.req("POST", "/v1/templates/from-image", {"name": name, "image": image, "size_mb": size_mb}, timeout=120)
        if code not in (200, 201, 202):
            raise Fail(f"template from-image {image} -> HTTP {code}: {str(b)[:200]}")
    st = g.until(lambda: next((t.get("state") for t in _templates(ctx) if t.get("name") == name
                                and t.get("state") in ("ready", "failed")), None), 1200, 10, f"template {name} build")
    if st != "ready":
        raise Fail(f"template {name} from {image} ended {st}")
    ctx.time("template_build", (clock() - t0) * 1000)
    return name


def make(ctx, **kw):
    """create + first exec, and the box really runs: a 2xx create whose box then sits in
    failed-start is a broken promise, not a slow one."""
    sid, _ = ctx.create(**kw)
    st = g.state_of(ctx, sid)
    if st != "running":
        st = ctx.wait_state(sid, {"running", "failed-start", "failed", "error"}, timeout=120, step=g.JOURNEY_POLL_S)
    if st != "running":
        raise Fail(f"create answered 2xx but {sid} is {st!r} ({kw.get('template') or ctx.t.template})")
    ctx.exec(sid, "true")
    return sid


def step(ctx, name):
    """with step(ctx, 'pip_install'): ... times one step of the journey."""
    class _S:
        def __enter__(self):
            self.t0 = clock()
            return self

        def __exit__(self, *exc):
            ctx.time(name, (clock() - self.t0) * 1000)
            return False
    return _S()


def expose(ctx, sid, port, public=True):
    code, b, ms = ctx.req("POST", f"/v1/sandboxes/{sid}/expose", {"port": port, "public": public})
    url = (b or {}).get("url") if isinstance(b, dict) else None
    if code not in (200, 201) or not url:
        raise Fail(f"expose {port} -> HTTP {code}: {str(b)[:160]}")
    if not g.resolvable(url):
        raise Skip(f"preview host of {url[:60]} does not resolve from this runner")
    return url


def edge_get(ctx, url, path="", want=None, timeout=60, what="edge", sid=None):
    """First 200 through the edge whose body contains `want` (polls: a fresh route
    or a waking box takes a moment). On failure, says what the edge answered and,
    given the sandbox, whether its guest network is even up."""
    hit = g.url_with_path(url, path) if path else url
    last = [None]

    def once():
        c, body = g.raw(ctx, "GET", hit, auth=False, absolute=True, timeout=30)
        last[0] = (c, body[:120])
        if c == 200 and (want is None or want.encode() in body):
            return body
        return None
    try:
        return g.until(once, timeout, 0.2, f"{what} serving {want!r}")
    except Fail:
        net = ""
        if sid:
            net = ctx.exec(sid, "cat /sys/class/net/eth0/operstate 2>&1; tr ' ' '\\n' </proc/cmdline | grep -E '^(pt|dnah)_ip='",
                           check_rc=False)[0].replace("\n", " ").strip()
        raise Fail(f"{what}: no 200 with {want!r} in {timeout}s; last edge answer {last[0]}; guest eth0/cmdline: {net or '?'}")


def start_detached(ctx, sid, cmd, pidfile):
    """A long-lived process that survives the exec (exec kills its process group)."""
    ctx.exec(sid, f"setsid sh -c 'echo $$ > {pidfile}; exec {cmd}' </dev/null >/tmp/giga-flow.log 2>&1 & {g.sh_wait_file(pidfile)}")
    pid = ctx.exec(sid, f"cat {pidfile}")[0].strip()
    if not pid.isdigit():
        raise Fail(f"detached process did not start ({cmd[:60]})")
    return pid


# ---------------------------------------------------------------------------------------
@check("flow.agent_quick_session", "flow", cost="light")
def agent_quick_session(ctx):
    """The shortest real agent loop on the base template: write a script, run it, serve its
    output on a port, read it through the edge, stop + start, and the SAME server answers
    again without being restarted (a resume keeps processes)."""
    with step(ctx, "create_to_first_exec"):
        sid = make(ctx, template=os.environ.get("GIGA_QUICK_TEMPLATE"))
    marker = f"giga-quick-{ctx.run_id}"
    with step(ctx, "write_and_run"):
        g.put_file(ctx, sid, "/root/site/job.sh", f"#!/bin/sh\necho {marker} > /root/site/index.html\n".encode())
        ctx.exec(sid, "chmod +x /root/site/job.sh && /root/site/job.sh")
    with step(ctx, "serve_and_expose"):
        g.serve_http(ctx, sid, 8780, "/root/site")
        url = expose(ctx, sid, 8780)
    with step(ctx, "edge_first_200"):
        edge_get(ctx, url, "index.html", marker, sid=sid)
    with step(ctx, "stop"):
        g.stop(ctx, sid)
    with step(ctx, "start"):
        g.start(ctx, sid)
    with step(ctx, "edge_after_resume"):
        edge_get(ctx, url, "index.html", marker, what="the edge after stop/start (same server, no restart)")


@check("flow.agent_coding_session", "flow", cost="heavy")
def agent_coding_session(ctx):
    """An agent builds a Python web app: template with a runtime, write the project,
    pip install a dependency (egress + disk), run the server, expose it, hit it through
    the edge, stop + start, and the files, the installed package and the RUNNING
    server are all still there."""
    tpl = ensure_template(ctx)
    with step(ctx, "create_to_first_exec"):
        sid = make(ctx, template=tpl, shape=(2, 2048, 10))
    app = (
        "import json, http.server, six\n"
        "class H(http.server.BaseHTTPRequestHandler):\n"
        "    def do_GET(self):\n"
        "        body = json.dumps({'six': six.__version__, 'marker': open('/root/app/marker').read().strip()}).encode()\n"
        "        self.send_response(200); self.send_header('Content-Type', 'application/json')\n"
        "        self.send_header('Content-Length', str(len(body))); self.end_headers(); self.wfile.write(body)\n"
        "    def log_message(self, *a): pass\n"
        "http.server.ThreadingHTTPServer(('0.0.0.0', 8781), H).serve_forever()\n")
    marker = f"giga-code-{ctx.run_id}"
    with step(ctx, "write_project"):
        g.put_file(ctx, sid, "/root/app/server.py", app.encode())
        g.put_file(ctx, sid, "/root/app/marker", marker.encode())
        g.put_file(ctx, sid, "/root/app/requirements.txt", b"six==1.16.0\n")
    with step(ctx, "pip_install"):
        out, rc, _ = ctx.exec(sid, "cd /root/app && python3 -m pip install --no-cache-dir -q -r requirements.txt 2>&1 | tail -3; "
                                   "python3 -c 'import six; print(six.__version__)'", timeout_ms=300000, check_rc=False)
        if "1.16.0" not in out:
            raise Fail(f"pip install did not yield six 1.16.0: {out[-200:]!r}")
    with step(ctx, "run_server"):
        pid = start_detached(ctx, sid, "python3 /root/app/server.py", "/run/giga-app.pid")
        g.until(lambda: "1.16.0" in ctx.exec(sid, "python3 -c \"import urllib.request;print(urllib.request.urlopen('http://127.0.0.1:8781/',timeout=3).read().decode())\"",
                                              check_rc=False)[0], 30, 1, "the app answering locally")
    with step(ctx, "expose"):
        url = expose(ctx, sid, 8781)
    with step(ctx, "edge_first_200"):
        edge_get(ctx, url, want=marker, sid=sid)
    with step(ctx, "stop"):
        g.stop(ctx, sid)
    with step(ctx, "start"):
        g.start(ctx, sid)
    with step(ctx, "edge_after_resume"):
        body = edge_get(ctx, url, want=marker, what="the app after stop/start")
    if b"1.16.0" not in body:
        raise Fail(f"after resume the app no longer imports six: {body[:120]!r}")
    if ctx.exec(sid, f"kill -0 {pid}", check_rc=False)[1] != 0:
        raise Fail(f"the server process {pid} did not survive stop/start (it was restarted, or the box cold-booted)")
    if ctx.exec(sid, "python3 -c 'import six'", check_rc=False)[1] != 0:
        raise Fail("the pip-installed package is gone after stop/start")


@check("flow.ci_job", "flow", cost="heavy")
def ci_job(ctx):
    """A CI job: install git, clone a public repo, install it with its test deps, run
    its tests, pack an artifact and download it intact, delete the box."""
    tpl = ensure_template(ctx)
    with step(ctx, "create_to_first_exec"):
        sid = make(ctx, template=tpl, shape=(2, 2048, 10))
    with step(ctx, "install_git"):
        out, rc, _ = ctx.exec(sid, "command -v git >/dev/null || (apt-get update -qq >/dev/null 2>&1 && "
                                   "DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends git ca-certificates >/dev/null 2>&1); "
                                   "git --version", timeout_ms=300000, check_rc=False)
        if "git version" not in out:
            raise Fail(f"could not get git in the sandbox (apt egress?): {out[-200:]!r}")
    with step(ctx, "git_clone"):
        ctx.exec(sid, "rm -rf /root/repo && git clone -q --depth 1 https://github.com/pallets/itsdangerous /root/repo",
                 timeout_ms=180000)
    with step(ctx, "install_deps"):
        ctx.exec(sid, "cd /root/repo && python3 -m pip install --no-cache-dir -q . pytest freezegun 2>&1 | tail -2",
                 timeout_ms=300000)
    with step(ctx, "run_tests"):
        out, rc, _ = ctx.exec(sid, "cd /root/repo && python3 -m pytest -q -x -p no:cacheprovider tests 2>&1 | tail -3",
                              timeout_ms=300000, check_rc=False)
        if rc != 0 or " passed" not in out:
            raise Fail(f"the repo's test suite did not pass in the sandbox (rc {rc}): {out[-240:]!r}")
        ctx.note(out.strip().splitlines()[-1][:120])
    with step(ctx, "pack_artifact"):
        want = ctx.exec(sid, "cd /root/repo && tar czf /tmp/artifact.tgz src && sha256sum /tmp/artifact.tgz | cut -c1-64")[0].strip()
    with step(ctx, "download_artifact"):
        _, body = g.get_file(ctx, sid, "/tmp/artifact.tgz", timeout=180)
    if hashlib.sha256(body).hexdigest() != want:
        raise Fail(f"downloaded artifact sha {hashlib.sha256(body).hexdigest()[:16]} != guest {want[:16]}")
    ctx.metric("artifact_bytes", len(body))
    with step(ctx, "delete"):
        ctx.delete(sid)


def ranged(ctx, sid, path, offset, limit):
    code, body = g.raw(ctx, "GET", f"/v1/sandboxes/{sid}/files?path={g.q(path)}&offset={offset}&limit={limit}", timeout=300)
    if code not in (200, 206):
        raise Fail(f"ranged GET {path} @{offset}+{limit} -> HTTP {code}: {body[:120]!r}")
    return body


@check("flow.data_job_200mb", "flow", cost="heavy")
def data_job(ctx):
    """A data job: upload 200 MB, process it in the sandbox, download the 200 MB result,
    and the bytes are exactly right end to end. A single PUT is capped (16 MiB through the
    host proxy, answered 413), so the client does what a user must: PUT 15 MiB parts
    and join them in the guest; it downloads in one GET, else in ranged GETs
    (?offset=&limit=). Throughput both ways is a metric."""
    size = int(os.environ.get("GIGA_DATA_MB", "200")) * 1024 * 1024
    part = 15 * 1024 * 1024
    blob = random.Random(ctx.run_id).randbytes(size)          # incompressible, reproducible
    want = hashlib.sha256(blob).hexdigest()
    sid = make(ctx, shape=(1, 1024, 10))
    ctx.exec(sid, "mkdir -p /root/parts")
    t0 = clock()
    n = -(-size // part)
    g.parallel(4, lambda w: [g.put_file(ctx, sid, f"/root/parts/p{i:05d}", blob[i * part:(i + 1) * part], timeout=300)
                             for i in range(w, n, 4)])
    ctx.exec(sid, "cat /root/parts/p* > /root/in.bin && rm -rf /root/parts", timeout_ms=300000)
    up = clock() - t0
    ctx.time("upload", up * 1000)
    ctx.metric("upload_MBps", round(size / 1048576 / up, 1))
    ctx.metric("upload_parts", n)
    with step(ctx, "process"):
        got = ctx.exec(sid, "sha256sum /root/in.bin | cut -c1-64; gzip -1 -c /root/in.bin > /root/out.gz; wc -c </root/out.gz",
                       timeout_ms=300000)[0].split()
    if got[0] != want:
        raise Fail(f"the uploaded file's sha in the guest {got[0][:16]} != the client's {want[:16]}")
    total = int(got[1])
    t0 = clock()
    code, out = g.get_file(ctx, sid, "/root/out.gz", timeout=600, expect=None)
    mode = "single"
    if code != 200 or len(out) != total:
        mode, chunk = "ranged", 15 * 1024 * 1024
        parts = g.parallel(4, lambda w: [(i, ranged(ctx, sid, "/root/out.gz", i * chunk, chunk))
                                         for i in range(w, -(-total // chunk), 4)])
        out = b"".join(b for _, b in sorted(x for p in parts for x in p))
        ctx.note(f"single GET of {total} bytes -> HTTP {code} ({len(out)} bytes); fell back to ranged GETs")
    down = clock() - t0
    ctx.time("download", down * 1000)
    ctx.metric("download_mode", mode)
    ctx.metric("download_MBps", round(total / 1048576 / max(down, 1e-3), 1))
    if len(out) != total or hashlib.sha256(gzip.decompress(out)).hexdigest() != want:
        raise Fail(f"the downloaded result ({len(out)} of {total} bytes, {mode}) does not decompress to the uploaded bytes")


@check("flow.long_lived_autostop_wake", "flow", cost="heavy")
def long_lived(ctx):
    """A long-lived agent: an ephemeral box with a 1-minute idle timer auto-stops; a request
    to its preview URL wakes it (auto-resume), the request is answered, and the agent's
    state (a running process, a file) is still there."""
    sid = make(ctx, template=os.environ.get("GIGA_QUICK_TEMPLATE"), type="ephemeral", auto_stop_minutes=1, auto_resume=True)
    marker = f"giga-wake-{ctx.run_id}"
    g.put_file(ctx, sid, "/root/site/index.html", marker.encode())
    g.serve_http(ctx, sid, 8782, "/root/site")
    pid = start_detached(ctx, sid, "sleep 1000000", "/run/giga-wake.pid")
    url = expose(ctx, sid, 8782)
    edge_get(ctx, url, "index.html", marker, sid=sid)
    t0 = clock()
    st = g.until(lambda: (lambda s: s if s in ("stopped", "archived") else None)(g.state_of(ctx, sid)),
                 int(os.environ.get("GIGA_AUTOSTOP_WAIT_S", "900")), 10, "the idle box auto-stopping")
    ctx.time("idle_to_autostop", (clock() - t0) * 1000)
    ctx.metric("autostop_state", st)
    with step(ctx, "wake_on_edge_request"):
        edge_get(ctx, url, "index.html", marker, timeout=180, what="auto-resume through the preview URL")
    if g.state_of(ctx, sid) != "running":
        raise Fail(f"after the wake request the box reads {g.state_of(ctx, sid)!r}, not running")
    if ctx.exec(sid, f"kill -0 {pid}", check_rc=False)[1] != 0:
        raise Fail("the agent's process did not survive auto-stop + wake")


@check("flow.fork_fanout_5", "flow", cost="heavy")
def fork_fanout(ctx):
    """Fork fan-out: prepare a box, fork it 5 times in parallel, each fork does its own
    work; every fork sees the parent's prepared data, none sees a sibling's, and the
    parent is untouched."""
    sid = make(ctx, shape=(1, 1024, 10))
    ctx.exec(sid, f"mkdir -p /root/work && echo {ctx.run_id} > /root/work/base && sync")
    def fork(i):
        t0 = clock()
        code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/fork", {}, timeout=240)
        fid = (b or {}).get("id") if isinstance(b, dict) else None
        if code not in (200, 201, 202) or not fid:
            return None, f"fork {i} -> HTTP {code}: {str(b)[:120]}", 0
        ctx.sandboxes.append(fid)       # the runner deletes it whatever happens
        ctx.created += 1
        ctx.wait_state(fid, {"running"}, timeout=300, step=0.5)
        ctx.exec(fid, "true")
        return fid, None, (clock() - t0) * 1000
    t0 = clock()
    forks = g.parallel(5, fork)
    ctx.time("fanout_all_running", (clock() - t0) * 1000)
    errs = [e for _, e, _ in forks if e]
    if errs:
        raise Fail("; ".join(errs[:3]))
    for _, _, ms in forks:
        ctx.time("fork_to_first_exec", ms)
    for i, (fid, _, _) in enumerate(forks):
        ctx.exec(fid, f"echo fork{i} > /root/work/mine")
    for i, (fid, _, _) in enumerate(forks):
        base = ctx.exec(fid, "cat /root/work/base")[0].strip()
        mine = ctx.exec(fid, "cat /root/work/mine")[0].strip()
        if base != ctx.run_id:
            raise Fail(f"fork {i} lacks the parent's prepared data ({base!r})")
        if mine != f"fork{i}":
            raise Fail(f"fork {i} sees {mine!r} in its own file: forks share a disk")
    if ctx.exec(sid, "test -e /root/work/mine && echo leaked || echo clean")[0].strip() != "clean":
        raise Fail("a fork's write showed up in the parent")


@check("flow.docker_in_sandbox", "flow", cost="heavy")
def docker_in_sandbox(ctx):
    """Docker inside a sandbox (kernel modules): on an Ubuntu template the user installs
    docker.io if the image lacks it, starts dockerd, and `docker run hello-world` works
    (image pull = egress, overlayfs + bridge = the guest kernel's modules)."""
    templates = _templates(ctx)
    names = [t.get("name") for t in templates if t.get("state") == "ready"]
    tpl = os.environ.get("GIGA_DOCKER_TEMPLATE") or next((n for n in ("kmod-ubuntu", "kortix-twin") if n in names), None)
    if not tpl:
        raise Skip("no docker-capable template on this target")
    selected = next((t for t in templates if t.get("name") == tpl or t.get("id") == tpl), {})
    # Catalogue defaults are template minimums, not optional sizing suggestions.
    shape = (max(2, selected.get("defaultCpu") or 0),
             max(2048, selected.get("defaultRamMb") or 0),
             max(20, selected.get("defaultDiskGb") or 0))
    sid = make(ctx, template=tpl, shape=shape)
    if not g.has(ctx, sid, "docker"):
        with step(ctx, "apt_install_docker"):
            out, rc, _ = ctx.exec(sid, "command -v apt-get >/dev/null || exit 3; apt-get update -qq >/dev/null 2>&1; "
                                       "DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends docker.io ca-certificates >/tmp/apt.log 2>&1; "
                                       "rc=$?; tail -n 3 /tmp/apt.log; exit $rc", timeout_ms=300000, check_rc=False)
        if rc == 3:
            raise Skip(f"template {tpl} has neither docker nor apt-get")
        if rc != 0:
            raise Fail(f"apt-get install docker.io failed (rc {rc}): {out[-200:]!r}")
    with step(ctx, "dockerd_ready"):
        ctx.exec(sid, "docker info >/dev/null 2>&1 || (setsid dockerd >/tmp/dockerd.log 2>&1 </dev/null & "
                      "for i in $(seq 1 60); do docker info >/dev/null 2>&1 && break; sleep 1; done); docker info >/dev/null",
                 timeout_ms=120000)
    with step(ctx, "docker_run_hello"):
        out, rc, _ = ctx.exec(sid, "docker run --rm hello-world 2>&1", timeout_ms=300000, check_rc=False)
    if rc != 0 or "Hello from Docker" not in out:
        raise Fail(f"docker run hello-world failed (rc {rc}): {out[-200:]!r}")
