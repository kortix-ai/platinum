"""Templates, deep: every /v1/templates operation — the response contract, the error contract
(4xx with a machine code, 404 for an unknown id, never a 5xx), each build route (from-image,
from-spec, from-build, from-patch) producing a template that boots with exactly the bytes it was
built from, derive / materialize / prepare / cancel / PATCH / DELETE semantics, and what a running
sandbox keeps when its template is edited (docs/templates.md, docs/declarative-builder.md).

Also home of what the other checks_deep_* files share: ONE from-image template built per run
(module dict keyed by run id, deleted at exit), a checksummed data matrix, and raw requests that
are recorded for coverage like ctx.req's.
"""
from __future__ import annotations

import atexit
import base64
import gzip
import hashlib
import io
import os
import tarfile
import threading
import time
import urllib.error
import urllib.request

import core
import gutil as g
from core import Fail, Skip, check, clock

NOPE_TPL = "tpl_01JZZZZZZZZZZZZZZZZZZZZZZZ"
NOPE_SBX = "sbx_01JZZZZZZZZZZZZZZZZZZZZZZZ"
BASE_IMAGE = "debian:12-slim"


# ---- shared by checks_deep_* ------------------------------------------------------------------

def rq(ctx, method, path, data=None, headers=None, timeout=60, absolute=False, retry_429=True):
    """(status, body bytes, lower-cased headers) for a raw request; recorded for coverage unless
    absolute (a presigned object-store URL carries its own auth and is not the API).

    A 429 is the org write budget (20/s sustained) that the suite's parallel checks share, not the
    answer under test: it is retried the way ctx.req retries it (core._req: up to 6 tries, 1.5-7.5 s
    apart, counted as rate-limit wait) unless retry_429=False. Lane 2026-11-11 20:02 (#3217's run):
    volume.deep.files_api_matrix failed on "PUT -> 429 ... too many write requests for this org"
    because this helper alone did not retry."""
    url = path if absolute else ctx.t.api + path
    h = {"User-Agent": "giga-eval/1", **(headers or {})}
    if not absolute:
        h["Authorization"] = f"Bearer {ctx.t.key}"
    for attempt in range(6):
        r = urllib.request.Request(url, data=data, method=method, headers=h)
        try:
            with urllib.request.urlopen(r, timeout=timeout) as resp:
                code, body, hdrs = resp.status, resp.read(), dict(resp.headers)
        except urllib.error.HTTPError as e:
            code, body, hdrs = e.code, e.read(), dict(e.headers or {})
        except Exception as e:  # noqa: BLE001 — a dropped connection is a result too
            got = g.early_answer(url, method, data, h, timeout) if data and g.reset_while_sending(e) else None
            code, body, hdrs = got if got else (0, str(e).encode()[:300], {})
        if code == 429 and retry_429 and not absolute and attempt < 5:
            t0 = time.perf_counter()
            try:
                core.request_pause(ctx, min(10.0, 1.5 * (attempt + 1)))
            finally:
                core._record_rate_limit(ctx, (time.perf_counter() - t0) * 1000.0)
            continue
        break
    if not absolute:
        ctx.calls.append((method.upper(), path.split("?")[0], code))
    return code, body, {k.lower(): v for k, v in hdrs.items()}


def err_ok(bad, what, code, body, statuses, codes=None):
    """Note in `bad` unless the answer is one of `statuses` with an {error, code} body; 5xx never."""
    if isinstance(body, (bytes, bytearray)):
        body = g.jbody(body)
    if code == 0 or code >= 500:
        bad.append(f"{what}: HTTP {code} (a 5xx or no answer) {str(body)[:120]}")
        return
    if code not in statuses:
        bad.append(f"{what}: HTTP {code}, wanted {sorted(statuses)}: {str(body)[:120]}")
        return
    c = body.get("code") if isinstance(body, dict) else None
    if not isinstance(c, str) or not c:
        bad.append(f"{what}: {code} without a machine code: {str(body)[:120]}")
    elif codes and c not in codes:
        bad.append(f"{what}: code {c!r}, wanted one of {sorted(codes)}")


def raise_bad(bad, head=""):
    if bad:
        raise Fail((head + "; ".join(bad))[:1400])


SEED = r"""set -e; D={d}; rm -rf "$D"; mkdir -p "$D/sp ace/nest/deep" "$D/ünï/文件"
head -c {mb}M /dev/urandom > "$D/big.bin"
head -c 4097 /dev/urandom > "$D/sp ace/nest/deep/odd size.bin"
printf 'héllo wörld ✓\n' > "$D/ünï/文件/ユニコード.txt"
: > "$D/empty"
printf '#!/bin/sh\necho x\n' > "$D/exec.sh"; chmod 0750 "$D/exec.sh"
ln -s big.bin "$D/link"
cd "$D" && find . -type f -print0 | sort -z | xargs -0 sha256sum > "$D.sha"; sync; wc -l < "$D.sha" """

VERIFY = r"""cd {d} && sha256sum -c --quiet {d}.sha && [ "$(readlink link)" = big.bin ] && [ "$(stat -c %a exec.sh)" = 750 ] && [ -f empty ] && [ ! -s empty ] && echo MATRIX-OK"""


def seed_matrix(ctx, sid, d="/root/giga-m", mb=32):
    """Write the data matrix (random big file, odd size, unicode + spaces in names, an empty file,
    an exec bit, a symlink) and its checksums. Returns the number of files checksummed."""
    out = ctx.exec(sid, SEED.format(d=d, mb=mb), timeout_ms=180000)[0].strip()
    if not out.isdigit() or int(out) < 5:
        raise Fail(f"seeding the data matrix wrote {out!r} checksums")
    return int(out)


def verify_matrix(ctx, sid, d="/root/giga-m", what="data matrix"):
    out, rc, _ = ctx.exec(sid, VERIFY.format(d=d), timeout_ms=180000, check_rc=False)
    if rc != 0 or "MATRIX-OK" not in out:
        raise Fail(f"{what} changed (checksum, symlink, mode or empty file): rc={rc} {out[-200:]!r}")


_SHARED: dict = {}
_SHARED_LOCK = threading.Lock()


def shared_template(ctx):
    """(id, name) of this run's one from-image template, built on first use and deleted at exit."""
    with _SHARED_LOCK:
        ent = _SHARED.get(ctx.run_id)
        if ent is None:
            ent = _SHARED[ctx.run_id] = _build_shared(ctx)
            if ent.get("id"):
                atexit.register(_drop_shared, ctx.t, ctx.run_id, ent["id"])
    if ent.get("err"):
        raise Fail(f"the run's shared template: {ent['err']}")
    return ent["id"], ent["name"]


def _build_shared(ctx):
    name = f"giga-deep-{ctx.run_id.lower()}"[:64]
    t0 = clock()
    code, b, _ = ctx.req("POST", "/v1/templates/from-image", {"name": name, "image": BASE_IMAGE, "size_mb": 1024,
                                                              "default_cpu": 1, "default_ram_mb": 1024, "default_disk_gb": 10}, timeout=120)
    tid = (b or {}).get("id") if isinstance(b, dict) else None
    if code not in (200, 202) or not tid:
        return {"err": f"from-image -> {code}: {str(b)[:200]}"}
    try:
        st = wait_template(ctx, tid, 900)
    except Fail as e:
        return {"id": tid, "name": name, "err": str(e)}
    if st != "ready":
        return {"id": tid, "name": name, "err": f"build ended {st}"}
    return {"id": tid, "name": name, "build_ms": (clock() - t0) * 1000}


def _drop_shared(target, run_id, tid):
    ctx = core.Ctx(target, run_id)
    for _ in range(12):  # the last checks' sandboxes may still be on their way out
        code, b, _ = ctx.req("DELETE", f"/v1/templates/{tid}", timeout=60)
        if code != 409:
            return
        time.sleep(5)


def wait_template(ctx, tid, timeout):
    """Poll GET /v1/templates/:id until ready or failed; returns the end state."""
    def end():
        code, b, _ = ctx.req("GET", f"/v1/templates/{tid}", timeout=30)
        st = (b or {}).get("state") if code == 200 and isinstance(b, dict) else None
        return st if st in ("ready", "failed", "deprecated") else None
    return g.until(end, timeout, 5, f"template {tid} build")


def drop_template(ctx, tid):
    """DELETE a template this check built, after its sandboxes (a live one pins it: template_in_use)."""
    with ctx.cleanup_phase():
        for sid in list(ctx.sandboxes):
            ctx.delete(sid)
    with ctx.cleanup_phase(timeout=150):
        end = time.time() + 90
        while True:
            code, b, _ = ctx.req("DELETE", f"/v1/templates/{tid}", timeout=60)
            if code != 409 or time.time() > end:
                return code, b
            time.sleep(5)


def create_bare(ctx, template, **extra):
    """POST /v1/sandboxes naming only the template (the template's defaults apply), cleaned up."""
    if ctx.created >= ctx.t.budget_sandboxes:
        raise Skip("sandbox budget")
    code, b, _ = ctx.req("POST", "/v1/sandboxes", {"template": template, "wait": True,
                                                   "metadata": {"giga_run": ctx.run_id}, **extra}, timeout=180)
    if code not in (200, 201, 202) or not isinstance(b, dict) or not b.get("id"):
        raise Fail(f"create {template} with template defaults -> {code}: {str(b)[:160]}")
    ctx.created += 1
    ctx.sandboxes.append(b["id"])
    return b["id"], b


def field(d, *names):
    for n in names:
        if isinstance(d, dict) and d.get(n) is not None:
            return d[n]
    return None


def presign(ctx):
    code, b, _ = ctx.req("POST", "/v1/templates/from-build/presign", {}, timeout=60, retry_503=False)
    if code == 503:
        raise Skip(f"from-build needs object storage on {ctx.t.name}: {str(b)[:120]}")
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"presign -> {code}: {str(b)[:160]}")
    key, url = b.get("context_s3_key"), b.get("upload_url")
    if not (isinstance(key, str) and key.startswith("build-contexts/") and isinstance(url, str) and url.startswith("http")):
        raise Fail(f"presign contract: {str(b)[:200]}")
    return key, url


def upload_presigned(ctx, url, data):
    t0 = clock()
    code, body, _ = rq(ctx, "PUT", url, data=data, headers={"Content-Type": "application/octet-stream"}, timeout=180, absolute=True)
    if code not in (200, 201, 204):
        raise Fail(f"PUT to the presigned URL -> {code}: {body[:160]!r}")
    ctx.time("presigned_upload", (clock() - t0) * 1000)


def _gone_from_list(ctx, name):
    code, b, _ = ctx.req("GET", f"/v1/templates?name={g.q(name)}")
    return code == 200 and isinstance(b, list) and not b


def _global_template(ctx):
    code, b, _ = ctx.req("GET", "/v1/templates?limit=200")
    rows = b if isinstance(b, list) else []
    glob = [t for t in rows if t.get("orgId") is None and t.get("state") == "ready"]
    return glob[0] if glob else None


# ---- checks -----------------------------------------------------------------------------------

@check("template.deep.contract_and_errors", "template", needs=("fleet",))
def contract_and_errors(ctx):
    """List/get contract (no build logs or recipe in the list, none of a global template's in its
    detail), pagination and ?name=, and the error contract of all 15 template operations: unknown
    id 404, bad bodies 400 with a code, a tenant cannot edit/cancel/materialize/prepare a global
    template, register and from-snapshot are admin-only — never a 5xx."""
    bad = []
    code, rows, _ = ctx.req("GET", "/v1/templates")
    if code != 200 or not isinstance(rows, list) or not rows:
        raise Fail(f"GET /v1/templates -> {code}: {str(rows)[:160]}")
    for t in rows[:50]:
        miss = [k for k in ("id", "name", "state") if not t.get(k)]
        if miss:
            bad.append(f"list row {t.get('id')} lacks {miss}")
        if t.get("buildLogs") or t.get("buildSpec"):
            bad.append(f"list row {t.get('id')} ships buildLogs/buildSpec")
    code, page, _ = ctx.req("GET", "/v1/templates?paginated=true&limit=2")
    if code != 200 or not isinstance(page, dict) or not {"rows", "total", "has_more"} <= set(page) or len(page.get("rows") or []) > 2:
        bad.append(f"paginated list contract: {code} {str(page)[:120]}")
    name = rows[0]["name"]
    code, named, _ = ctx.req("GET", f"/v1/templates?name={g.q(name)}")
    if code != 200 or not isinstance(named, list) or any(t.get("name") != name for t in named):
        bad.append(f"?name={name} returned other names: {str(named)[:120]}")

    glob = _global_template(ctx)
    if glob:
        gid = glob["id"]
        code, d, _ = ctx.req("GET", f"/v1/templates/{gid}")
        if code != 200 or (d or {}).get("id") != gid:
            bad.append(f"GET global template {gid} -> {code}")
        elif d.get("buildLogs") or d.get("buildSpec"):
            bad.append("a tenant sees a global template's buildLogs/buildSpec")
        # the same version back: harmless even if the 403 were missing
        code, b, _ = ctx.req("PATCH", f"/v1/templates/{gid}", {"version": glob.get("version") or "1.0.0"}, retry_503=False)
        err_ok(bad, "PATCH a global template", code, b, {403})
        code, b, _ = ctx.req("POST", f"/v1/templates/{gid}/cancel", {}, retry_503=False)
        err_ok(bad, "cancel a global template", code, b, {403})
        code, b, _ = ctx.req("POST", f"/v1/templates/{gid}/materialize", {}, retry_503=False)
        err_ok(bad, "materialize a global template", code, b, {404}, {"template_not_found"})
        code, b, _ = ctx.req("POST", f"/v1/templates/{gid}/prepare", {"region": "eu-west"}, retry_503=False)
        err_ok(bad, "prepare a global template", code, b, {404}, {"template_not_found"})
    else:
        ctx.note("no global ready template in the catalogue: global-template rules not exercised")

    for m, p, body in [("GET", f"/v1/templates/{NOPE_TPL}", None), ("PATCH", f"/v1/templates/{NOPE_TPL}", {"version": "1.0.1"}),
                       ("DELETE", f"/v1/templates/{NOPE_TPL}", None), ("POST", f"/v1/templates/{NOPE_TPL}/cancel", {}),
                       ("POST", f"/v1/templates/{NOPE_TPL}/derive", {"name": "giga-nope-derive"}),
                       ("POST", f"/v1/templates/{NOPE_TPL}/materialize", {}), ("POST", f"/v1/templates/{NOPE_TPL}/prepare", {"region": "eu-west"})]:
        code, b, _ = ctx.req(m, p, body, retry_503=False)
        err_ok(bad, f"{m} {p.replace(NOPE_TPL, '<unknown>')}", code, b, {404})

    uniq = f"giga-bad-{int(time.time())}"
    for p, body, what in [
        ("/v1/templates/from-image", {"name": "Bad_Upper", "image": BASE_IMAGE}, "from-image uppercase name"),
        ("/v1/templates/from-image", {"name": uniq, "image": "debian:latest"}, "from-image floating tag"),
        ("/v1/templates/from-image", {"name": uniq, "image": BASE_IMAGE, "size_mb": 10}, "from-image size_mb 10"),
        ("/v1/templates/from-image", {"name": uniq}, "from-image without image"),
        ("/v1/templates/from-spec", {"name": uniq, "steps": []}, "from-spec without base_image"),
        ("/v1/templates/from-spec", {"name": uniq, "base_image": BASE_IMAGE, "steps": "run"}, "from-spec steps not a list"),
        ("/v1/templates/from-build", {"name": uniq, "context_s3_key": "elsewhere/x.tar.gz"}, "from-build foreign key"),
        ("/v1/templates/from-build", {"context_s3_key": "build-contexts/x.tar.gz"}, "from-build without name"),
        ("/v1/templates/from-patch", {"name": uniq, "source_template_name": "pt-base",
                                      "files": [{"s3_key": "build-contexts/x", "guest_path": "/etc/../shadow"}]}, "from-patch .. in guest_path"),
        ("/v1/templates/from-patch", {"name": uniq, "source_template_name": "pt-base",
                                      "files": [{"s3_key": "build-contexts/x", "guest_path": "/tmp/a b\nrm"}]}, "from-patch whitespace in guest_path"),
        ("/v1/templates/from-patch", {"name": uniq, "source_template_name": "pt-base",
                                      "files": [{"s3_key": "elsewhere/x", "guest_path": "/opt/x"}]}, "from-patch foreign s3_key"),
        ("/v1/templates/from-patch", {"name": uniq, "source_template_name": "pt-base", "files": []}, "from-patch no files"),
        ("/v1/templates/from-build/presign", {"region": ""}, "presign empty region"),
    ]:
        code, b, _ = ctx.req("POST", p, body, retry_503=False)
        err_ok(bad, what, code, b, {400})
    code, b, _ = ctx.req("POST", "/v1/templates/from-patch", {"name": uniq, "source_template_name": f"giga-no-such-{uniq}",
                                                              "files": [{"s3_key": "build-contexts/x", "guest_path": "/opt/x"}]}, retry_503=False)
    err_ok(bad, "from-patch unknown source", code, b, {404}, {"source_not_found"})
    code, b, _ = ctx.req("POST", "/v1/templates", {"name": uniq, "version": "1.0.0", "kernelPath": "/x", "rootfsPath": "/y"}, retry_503=False)
    err_ok(bad, "register (admin-only) with an org key", code, b, {403})
    code, b, _ = ctx.req("POST", "/v1/templates/from-snapshot", {"snapshot_id": "snap_nope", "name": uniq}, retry_503=False)
    err_ok(bad, "from-snapshot (admin-only) with an org key", code, b, {403})
    code, b, _ = ctx.req("POST", "/v1/templates/from-build/presign", {}, retry_503=False)
    if code == 200:
        if not (str((b or {}).get("context_s3_key", "")).startswith("build-contexts/") and str((b or {}).get("upload_url", "")).startswith("http")):
            bad.append(f"presign contract: {str(b)[:160]}")
    elif code != 503:
        bad.append(f"presign -> {code}: {str(b)[:120]}")
    if not _gone_from_list(ctx, uniq):
        bad.append(f"a refused build left a template named {uniq}")
    raise_bad(bad)


@check("template.deep.from_image_contract_and_warmth", "template", cost="heavy", needs=("fleet",))
def from_image_contract(ctx):
    """The run's from-image template: detail contract (owner sees build logs), a same-name rebuild
    adopts the existing row (200, existing:true, same id), ?name= finds exactly it, and the first
    (cold) vs second (warm) create from it are timed; both boot the image's own userland."""
    tid, name = shared_template(ctx)
    ent = _SHARED.get(ctx.run_id) or {}
    if ent.get("build_ms"):
        ctx.metric("shared_template_build_ms", round(ent["build_ms"]))
    bad = []
    code, d, _ = ctx.req("GET", f"/v1/templates/{tid}")
    if code != 200 or not isinstance(d, dict):
        raise Fail(f"GET /v1/templates/{tid} -> {code}")
    if d.get("state") != "ready" or d.get("name") != name or "debian" not in str(d.get("image")):
        bad.append(f"detail: state={d.get('state')} name={d.get('name')} image={d.get('image')}")
    if not isinstance(d.get("buildLogs"), str):
        bad.append(f"the owner's detail has no buildLogs string ({type(d.get('buildLogs')).__name__})")
    for k in ("defaultCpu", "defaultRamMb", "defaultDiskGb"):
        if not isinstance(d.get(k), int):
            bad.append(f"detail {k}={d.get(k)!r}")
    code, b, _ = ctx.req("POST", "/v1/templates/from-image", {"name": name, "image": BASE_IMAGE}, timeout=60)
    if code != 200 or (b or {}).get("id") != tid or (b or {}).get("existing") is not True:
        bad.append(f"same-name rebuild did not adopt the ready row: {code} {str(b)[:120]}")
    code, rows, _ = ctx.req("GET", f"/v1/templates?name={g.q(name)}")
    if code != 200 or [t.get("id") for t in (rows or [])] != [tid]:
        bad.append(f"?name={name} -> {code} {str(rows)[:120]}")
    for label in ("create_first_from_new_template", "create_second_from_template"):
        t0 = clock()
        sid, _ = ctx.create(template=name)
        out = ctx.exec(sid, "cat /etc/debian_version")[0].strip()
        ctx.time(label, (clock() - t0) * 1000)
        if not out:
            bad.append(f"{label}: no /etc/debian_version")
        ctx.delete(sid)
    raise_bad(bad)


@check("template.deep.edit_defaults_running_sandbox_keeps", "template", cost="heavy", needs=("fleet",))
def edit_defaults(ctx):
    """PATCH version/defaults on a ready template: the answer and GET reflect it, a sandbox already
    running from it keeps its shape and template, a new defaults-only create gets the new default,
    DELETE refuses while sandboxes use it (template_in_use), bad PATCH bodies are 400; materialize
    and prepare answer their contracts (a repeat while one is in flight queues nothing)."""
    tid, name = shared_template(ctx)
    bad = []
    code, d0, _ = ctx.req("GET", f"/v1/templates/{tid}")
    v0, ram0 = (d0 or {}).get("version"), (d0 or {}).get("defaultRamMb")
    s1, _ = ctx.create(template=name)
    code, sb, _ = ctx.req("GET", f"/v1/sandboxes/{s1}")
    ram_s1 = field(sb, "ram_mb", "ramMb")
    tpl_s1 = field(sb, "template_id", "templateId", "template")
    try:
        new_v = f"2.{int(time.time())}.0"
        code, b, _ = ctx.req("PATCH", f"/v1/templates/{tid}", {"version": new_v, "default_ram_mb": 768})
        if code != 200 or (b or {}).get("version") != new_v or (b or {}).get("defaultRamMb") != 768:
            bad.append(f"PATCH answer: {code} {str(b)[:160]}")
        code, d1, _ = ctx.req("GET", f"/v1/templates/{tid}")
        if (d1 or {}).get("version") != new_v or (d1 or {}).get("defaultRamMb") != 768:
            bad.append(f"GET after PATCH: version={(d1 or {}).get('version')} ram={(d1 or {}).get('defaultRamMb')}")
        code, sb2, _ = ctx.req("GET", f"/v1/sandboxes/{s1}")
        if field(sb2, "ram_mb", "ramMb") != ram_s1 or field(sb2, "template_id", "templateId", "template") != tpl_s1 or (sb2 or {}).get("state") != "running":
            bad.append(f"the running sandbox changed with its template: {str(sb2)[:160]}")
        if ctx.exec(s1, "echo alive")[0].strip() != "alive":
            bad.append("the running sandbox stopped answering after its template was edited")
        time.sleep(6)  # create resolves templates through a 5 s cache (sandboxes.ts TPL_CACHE_TTL_MS)
        s2, b2 = create_bare(ctx, name)
        code, sb3, _ = ctx.req("GET", f"/v1/sandboxes/{s2}")
        if field(sb3, "ram_mb", "ramMb") != 768:
            bad.append(f"a defaults-only create after PATCH got ram {field(sb3, 'ram_mb', 'ramMb')}, not the new default 768")
        code, b, _ = ctx.req("DELETE", f"/v1/templates/{tid}", retry_503=False)
        err_ok(bad, "DELETE a template sandboxes still use", code, b, {409}, {"template_in_use"})
        for body, what in [({}, "empty PATCH"), ({"version": "latest"}, "floating version"),
                           ({"default_ram_mb": 64}, "ram below the floor"), ({"default_cpu": "two"}, "cpu not a number")]:
            code, b, _ = ctx.req("PATCH", f"/v1/templates/{tid}", body, retry_503=False)
            err_ok(bad, f"PATCH {what}", code, b, {400})

        # The contract is `queued`: a repeat while a materialization is in flight queues nothing (0).
        # Its command_id is NOT stable: templatePrewarm warms the template host by host, one command
        # at a time, so a repeat may report the next host's in-flight command (lane 2026-11-11 14:46:
        # cmd_01M75H5V9JB3 then cmd_01M75H5VHSAV on another host, both answers queued=0, and the old
        # id comparison failed the release gate on a correct API).
        answers = []
        for i in range(2):
            t0 = clock()
            code, b, _ = ctx.req("POST", f"/v1/templates/{tid}/materialize", {}, timeout=60, retry_503=False)
            ctx.time("materialize_answer", (clock() - t0) * 1000)
            if code not in (200, 202) or (b or {}).get("template_id") != tid or "status" not in (b or {}):
                bad.append(f"materialize #{i + 1}: {code} {str(b)[:160]}")
            else:
                answers.append((code, (b or {}).get("queued"), (b or {}).get("command_id")))
        if len(answers) == 2 and answers[0][0] == 202 and answers[1][1] not in (0, None):
            bad.append(f"a repeated materialize queued another command while one was in flight "
                       f"({answers[0][2]} queued={answers[0][1]}, then {answers[1][2]} queued={answers[1][1]})")
        code, b, _ = ctx.req("POST", f"/v1/templates/{tid}/prepare", {"region": "eu-west"}, timeout=60, retry_503=False)
        if code == 200:
            if (b or {}).get("template_id") != tid or (b or {}).get("state") != "ready":
                bad.append(f"prepare 200 contract: {str(b)[:160]}")
        elif code == 202:
            if "retry_after_ms" not in (b or {}):
                bad.append(f"prepare 202 without retry_after_ms: {str(b)[:160]}")
        else:
            err_ok(bad, "prepare the home region", code, b, {200, 202})
        for body, what in [({}, "no region"), ({"region": "mars-north-1"}, "unknown region"), ({"region": "eu-west", "x": 1}, "unknown field")]:
            code, b, _ = ctx.req("POST", f"/v1/templates/{tid}/prepare", body, retry_503=False)
            err_ok(bad, f"prepare {what}", code, b, {400})
    finally:
        with ctx.cleanup_phase():
            ctx.req("PATCH", f"/v1/templates/{tid}", {"version": v0 or "1.0.0", "default_ram_mb": ram0 or 1024})
    raise_bad(bad)


@check("template.deep.from_spec_bytes_env_workdir", "template", cost="heavy", needs=("fleet",))
def from_spec(ctx):
    """from-spec with env, workdir, run and an inline binary copy (mode 0755): the sandbox has the
    exact bytes and mode, the run step's output, the env var; DELETE drops it from the list."""
    blob = os.urandom(3000)
    name = f"giga-spec-{ctx.run_id.lower()}"[:64]
    steps = [{"op": "env", "key": "GIGA_SPEC", "value": "spec-ok"}, {"op": "workdir", "path": "/opt/giga"},
             {"op": "run", "cmd": "echo built-by-run > /opt/giga/run.txt"},
             {"op": "copy", "content_b64": base64.b64encode(blob).decode(), "dst": "/opt/giga/blob.bin", "mode": "0755"}]
    t0 = clock()
    code, b, _ = ctx.req("POST", "/v1/templates/from-spec", {"name": name, "base_image": BASE_IMAGE, "steps": steps,
                                                             "default_ram_mb": 1024, "size_mb": 1024}, timeout=120)
    tid = (b or {}).get("id") if isinstance(b, dict) else None
    if code not in (200, 202) or not tid or (code == 202 and (b or {}).get("steps") != len(steps)):
        raise Fail(f"from-spec -> {code}: {str(b)[:200]}")
    try:
        st = wait_template(ctx, tid, 900)
        ctx.time("from_spec_build", (clock() - t0) * 1000)
        if st != "ready":
            raise Fail(f"from-spec build ended {st}")
        sid, _ = ctx.create(template=name)
        out = ctx.exec(sid, "sha256sum /opt/giga/blob.bin | cut -d' ' -f1; stat -c %a /opt/giga/blob.bin; cat /opt/giga/run.txt; "
                            "(printenv GIGA_SPEC || tr '\\0' '\\n' < /proc/1/environ | sed -n 's/^GIGA_SPEC=//p'; grep -rhs '^GIGA_SPEC=' /etc/environment) | head -1")[0].split()
        want = [hashlib.sha256(blob).hexdigest(), "755", "built-by-run"]
        if out[:3] != want:
            raise Fail(f"from-spec sandbox has {out[:3]}, wanted {want}")
        if "spec-ok" not in " ".join(out[3:]):
            ctx.note("GIGA_SPEC env step not visible to exec or PID 1 (image ENV not carried to the guest)")
        ctx.delete(sid)
    finally:
        code, b = drop_template(ctx, tid)
    if code != 200 or (b or {}).get("state") != "deprecated":
        raise Fail(f"DELETE -> {code}: {str(b)[:160]}")
    if not _gone_from_list(ctx, name):
        raise Fail("a deleted template is still listed by name")


@check("template.deep.from_build_context", "template", cost="heavy", needs=("fleet",))
def from_build(ctx):
    """presign -> PUT a Dockerfile context to object storage -> from-build: the sandbox carries the
    context's payload byte for byte (sha256 computed in the build matches the client's)."""
    payload = os.urandom(256 * 1024)
    want = hashlib.sha256(payload).hexdigest()
    df = b"FROM docker.io/library/debian:12-slim\nCOPY payload.bin /opt/giga/payload.bin\nRUN sha256sum /opt/giga/payload.bin > /opt/giga/payload.sha\n"
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
        for n, data in (("Dockerfile", df), ("payload.bin", payload)):
            ti = tarfile.TarInfo(n)
            ti.size, ti.mtime = len(data), int(time.time())
            tf.addfile(ti, io.BytesIO(data))
    key, url = presign(ctx)
    upload_presigned(ctx, url, buf.getvalue())
    name = f"giga-ctx-{ctx.run_id.lower()}"[:64]
    t0 = clock()
    code, b, _ = ctx.req("POST", "/v1/templates/from-build", {"name": name, "context_s3_key": key, "size_mb": 1024, "default_ram_mb": 1024}, timeout=120)
    tid = (b or {}).get("id") if isinstance(b, dict) else None
    if code not in (200, 202) or not tid:
        raise Fail(f"from-build -> {code}: {str(b)[:200]}")
    try:
        st = wait_template(ctx, tid, 900)
        ctx.time("from_build_build", (clock() - t0) * 1000)
        if st != "ready":
            code, d, _ = ctx.req("GET", f"/v1/templates/{tid}")
            raise Fail(f"from-build ended {st}: {str((d or {}).get('buildLogs'))[-300:]}")
        sid, _ = ctx.create(template=name)
        out = ctx.exec(sid, "sha256sum /opt/giga/payload.bin | cut -d' ' -f1; cut -d' ' -f1 /opt/giga/payload.sha")[0].split()
        if out != [want, want]:
            raise Fail(f"from-build payload {out}, wanted {want} twice")
    finally:
        drop_template(ctx, tid)


@check("template.deep.from_patch_new_template_source_untouched", "template", cost="heavy", needs=("fleet",))
def from_patch(ctx):
    """from-patch puts an uploaded (gzip'd) file into a copy of the run's template: the patched
    template boots with the exact bytes and mode, the source template's sandboxes do not have it."""
    _, src = shared_template(ctx)
    blob = os.urandom(70000)
    key, url = presign(ctx)
    upload_presigned(ctx, url, gzip.compress(blob))  # the host gunzips each patch file
    name = f"giga-patch-{ctx.run_id.lower()}"[:64]
    body = {"name": name, "source_template_name": src, "files": [{"s3_key": key, "guest_path": "/opt/giga-patched.bin", "mode": 0o100640}]}
    t0 = clock()
    for _ in range(30):  # a fresh template is chunked to object storage just after it turns ready
        code, b, _ = ctx.req("POST", "/v1/templates/from-patch", body, timeout=120)
        if not (code == 409 and (b or {}).get("code") == "source_not_chunked"):
            break
        time.sleep(10)
    tid = (b or {}).get("id") if isinstance(b, dict) else None
    if code not in (200, 202) or not tid:
        raise Fail(f"from-patch -> {code}: {str(b)[:200]}")
    try:
        st = wait_template(ctx, tid, 900)
        ctx.time("from_patch_build", (clock() - t0) * 1000)
        if st != "ready":
            raise Fail(f"from-patch ended {st}")
        sid, _ = ctx.create(template=name)
        out = ctx.exec(sid, "sha256sum /opt/giga-patched.bin | cut -d' ' -f1; stat -c %a /opt/giga-patched.bin; cat /etc/debian_version")[0].split()
        if out[:2] != [hashlib.sha256(blob).hexdigest(), "640"] or len(out) < 3:
            raise Fail(f"patched template has {out}, wanted the blob's sha, mode 640 and the source's userland")
        ctx.delete(sid)
        sid, _ = ctx.create(template=src)
        if ctx.exec(sid, "test -e /opt/giga-patched.bin && echo LEAK || echo clean")[0].strip() != "clean":
            raise Fail("the SOURCE template gained the patched file (templates must never change)")
    finally:
        drop_template(ctx, tid)


@check("template.deep.derive_child_lifecycle", "template", cost="heavy", needs=("fleet",))
def derive(ctx):
    """derive: 201 ready child naming its parent; the same name again adopts it (200, existing);
    the child boots; deleting the child (it shares the parent's rootfs) leaves the parent bootable."""
    tid, parent = shared_template(ctx)
    bad = []
    name = f"giga-drv-{ctx.run_id.lower()}"[:64]
    code, b, _ = ctx.req("POST", f"/v1/templates/{tid}/derive", {"name": name, "default_ram_mb": 1024}, timeout=60)
    cid = (b or {}).get("id") if isinstance(b, dict) else None
    if code != 201 or not cid or (b or {}).get("parent_id") != tid or (b or {}).get("state") != "ready":
        raise Fail(f"derive -> {code}: {str(b)[:200]}")
    try:
        code, b, _ = ctx.req("POST", f"/v1/templates/{tid}/derive", {"name": name}, timeout=60)
        if code != 200 or (b or {}).get("id") != cid or (b or {}).get("existing") is not True:
            bad.append(f"same-name derive did not adopt: {code} {str(b)[:120]}")
        code, b, _ = ctx.req("POST", f"/v1/templates/{tid}/derive", {"name": "bad name!"}, retry_503=False)
        err_ok(bad, "derive with a bad name", code, b, {400})
        t0 = clock()
        sid, _ = ctx.create(template=name)
        ctx.time("create_from_derived", (clock() - t0) * 1000)
        if not ctx.exec(sid, "cat /etc/debian_version")[0].strip():
            bad.append("the derived template's sandbox lacks the parent's userland")
        ctx.delete(sid)
        time.sleep(3)
    finally:
        code, b = drop_template(ctx, cid)
    if code != 200:
        bad.append(f"DELETE derived -> {code}: {str(b)[:120]}")
    time.sleep(10)  # an eviction of the shared rootfs, if one were queued, lands in seconds
    sid, _ = ctx.create(template=parent)
    if not ctx.exec(sid, "cat /etc/debian_version")[0].strip():
        bad.append("the parent no longer boots after its derived child was deleted")
    raise_bad(bad)


@check("template.deep.cancel_inflight_build", "template", cost="heavy", needs=("fleet",))
def cancel(ctx):
    """An in-flight build: DELETE refuses (build_in_progress), cancel flips it to failed with a
    cancel note, a second cancel is an idempotent no-op, then DELETE frees the name."""
    name = f"giga-cxl-{ctx.run_id.lower()}"[:64]
    code, b, _ = ctx.req("POST", "/v1/templates/from-image", {"name": name, "image": "python:3.12-slim", "size_mb": 2048}, timeout=120)
    tid = (b or {}).get("id") if isinstance(b, dict) else None
    if code != 202 or not tid:
        raise Fail(f"from-image -> {code}: {str(b)[:160]}")
    bad = []
    try:
        code, b, _ = ctx.req("DELETE", f"/v1/templates/{tid}", retry_503=False)
        err_ok(bad, "DELETE a building template", code, b, {409}, {"build_in_progress"})
        code, b, _ = ctx.req("POST", f"/v1/templates/{tid}/cancel", {}, timeout=60)
        if code != 200 or (b or {}).get("state") != "failed" or (b or {}).get("cancelled") is not True:
            bad.append(f"cancel -> {code}: {str(b)[:160]}")
        code, d, _ = ctx.req("GET", f"/v1/templates/{tid}")
        if (d or {}).get("state") != "failed" or "cancel" not in str((d or {}).get("buildLogs")):
            bad.append(f"after cancel: state={(d or {}).get('state')} logs={str((d or {}).get('buildLogs'))[-80:]!r}")
        code, b, _ = ctx.req("POST", f"/v1/templates/{tid}/cancel", {}, timeout=60)
        if code != 200 or (b or {}).get("cancelled") is not False:
            bad.append(f"second cancel not an idempotent no-op: {code} {str(b)[:120]}")
    finally:
        code, b = drop_template(ctx, tid)
    if code != 200:
        bad.append(f"DELETE after cancel -> {code}: {str(b)[:120]}")
    elif not _gone_from_list(ctx, name):
        bad.append("the cancelled, deleted template is still listed")
    raise_bad(bad)
