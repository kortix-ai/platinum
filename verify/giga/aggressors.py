"""Aggressor adapters for the continuity matrix (CONTINUITY.md columns C1–C20). Not a check file.

Each adapter turns one LOAD.md scenario into an aggressor: load that runs in OTHER orgs, in
bounded rounds, beside a victim workflow (checks_continuity.py), until the victim is done.
They reuse the scenario files' own helpers (checks_load_storms, checks_load_cp,
checks_load_pressure, chaos) and add nothing to them.

Intensity: small (Dev: ≤6 boxes), knee (the twin: where LOAD.md shows the host's knee),
large (the load lane). Adapters create their boxes with raw POSTs (not Ctx.create), so a
long run of rounds is not cut short by the per-check sandbox budget; every box is tagged
with the run's giga_run and deleted by the adapter or the aggressor's teardown.
"""
from __future__ import annotations

import concurrent.futures as cf
import hashlib
import os
import shlex
import threading
import time

import gutil as g
import loadkit as lk
from core import Fail, Skip, StateLoss, clock
from loadkit import Aggressor, register_aggressor


# ----------------------------------------------------------------------------- helpers

def _shape(c, default=(1, 1024, 10)):
    lo = c.t.meta.get("min_shape")
    cpu, ram, disk = tuple(c.t.meta.get("load_shape") or default)
    if lo:
        cpu, ram, disk = max(cpu, lo[0]), max(ram, lo[1]), max(disk, lo[2])
    return cpu, ram, disk


def _tpl(c):
    return c.t.meta.get("load_template") or c.t.template


def mk(c, template=None, shape=None, tag="aggressor", wait=True):
    """POST a box (wait=True) in this org; (sid, code, why). A 429/503 is a shed, not an error.
    A box of the target's own template is clamped to its meta.min_shape."""
    cpu, ram, disk = shape or _shape(c)
    lo = c.t.meta.get("min_shape")
    if lo and (template or _tpl(c)) == c.t.template:
        cpu, ram, disk = max(cpu, lo[0]), max(ram, lo[1]), max(disk, lo[2])
    body = {"template": template or _tpl(c), "cpu": cpu, "ram_mb": ram, "disk_gb": disk,
            "metadata": {"giga_run": c.run_id, "giga_aggressor": tag}}
    if wait:
        body["wait"] = True
    code, b, _ = c.req("POST", "/v1/sandboxes", body, timeout=240, retry_503=False, retry_429=False)
    sid = b.get("id") if isinstance(b, dict) else None
    if sid:
        c.sandboxes.append(sid)
    if code not in (200, 201, 202) or not sid:
        return None, code, str((b or {}).get("error") if isinstance(b, dict) else b)[:120]
    return sid, code, None


def rm(c, sid):
    """DELETE a box. Only a delete the API took (lk.GONE) drops it from c.sandboxes: under C6 the
    org sits at its write limit, a DELETE can draw 429 through all six tries, and dropping it
    anyway lost the box from every list giga keeps (2026-10-18: 62 boxes outlived their runs).
    A box still listed is deleted again by the aggressor's teardown and the run's reap."""
    code = 0
    try:
        code = c.req("DELETE", f"/v1/sandboxes/{sid}", timeout=60)[0]
    except Exception:  # noqa: BLE001 — teardown and the run's reap retry what is left
        pass
    if code in lk.GONE and sid in c.sandboxes:
        c.sandboxes.remove(sid)
    return code


def run(c, sid, cmd, timeout_ms=60000):
    """(code, rc, stdout) of one exec; never raises."""
    code, b, _ = c.req("POST", f"/v1/sandboxes/{sid}/exec", {"cmd": cmd, "timeout_ms": timeout_ms},
                       timeout=timeout_ms / 1000 + 30, retry_503=False, retry_429=False)
    out = (b.get("result") or b) if isinstance(b, dict) else {}
    return code, out.get("exit_code"), str(out.get("stdout") or "")


def pmap(fn, items, par=16):
    if not items:
        return []
    with cf.ThreadPoolExecutor(max(1, min(par, len(items)))) as ex:
        return list(ex.map(fn, items))


def tally(results):
    """[{ok, shed?, code?, error?}] -> the counts an Aggressor round returns."""
    out = {"ops": 0, "ok": 0, "shed": 0, "errors": 0, "error_kinds": {}}
    for r in results:
        if r is None:
            continue
        out["ops"] += 1
        if r.get("ok"):
            out["ok"] += 1
        elif r.get("shed") or r.get("code") in (429, 503):
            out["shed"] += 1
        else:
            out["errors"] += 1
            k = str(r.get("error") or f"http {r.get('code')}")[:80]
            out["error_kinds"][k] = out["error_kinds"].get(k, 0) + 1
    return out


class _Boxes(Aggressor):
    """An aggressor that holds n boxes spread over its orgs (setup) and deletes them (teardown)."""
    box_counts = (2, 8, 24)
    box_shape = None
    box_template = None

    def setup(self):
        n = self.size(*self.box_counts)
        jobs = [self.org() for _ in range(n)]

        def one(c):
            sid, code, why = mk(c, template=self.box_template and self.box_template(c), shape=self.box_shape,
                                tag=self.name)
            return (c, sid) if sid else (c, None, code, why)
        got = pmap(one, jobs, par=8)
        self.boxes = [x for x in got if len(x) == 2]
        bad = [x for x in got if len(x) != 2]
        if not self.boxes:
            raise Skip(f"{self.name}: no aggressor box could be created ({bad[0][2]} {bad[0][3]})" if bad else "no boxes")
        if bad:
            self.stats["setup_short"] = f"{len(bad)} of {n} boxes refused ({bad[0][2]} {bad[0][3]})"
        self.after_setup()

    def after_setup(self):
        pass

    def teardown(self):
        for c, sid in getattr(self, "boxes", []):
            rm(c, sid)


# ----------------------------------------------------------------------------- C1 create storm (L2)

@register_aggressor("C1")
class CreateStorm(Aggressor):
    """Bursts of creates arriving over 10 s, each create → first exec → delete (L2)."""
    name = "create_storm"

    def round(self):
        n = self.size(6, 24, 50)
        jobs = [(self.org(), i * 10.0 / n) for i in range(n)]
        t0 = time.time()

        def one(job):
            c, at = job
            self.stop.wait(max(0.0, t0 + at - time.time()))
            sid, code, why = mk(c, tag=self.name)
            if not sid:
                return {"ok": False, "code": code, "error": f"create {code}: {why}"}
            ec, rc, out = run(c, sid, "echo up")
            rm(c, sid)
            if ec != 200 or rc != 0 or out != "up\n":
                return {"ok": False, "code": ec, "error": f"first exec {ec} rc={rc}"}
            return {"ok": True}
        return tally(pmap(one, jobs, par=n))


# ----------------------------------------------------------------------------- C2 resume storm (L5)

@register_aggressor("C2")
class ResumeStorm(_Boxes):
    """n stopped boxes with RAM state + a live process all /start within seconds; every one is
    checked for state afterwards (L5). Alternates local and remote (evicted) rounds when the
    target has host access."""
    name = "resume_storm"
    box_counts = (4, 16, 40)

    def after_setup(self):
        import checks_load_storms as st
        self.st = st
        mb = self.size(32, 128, 256)
        self.armed = {}
        for c, sid in self.boxes:
            try:
                self.armed[sid] = (c, *lk.arm_state(c, sid, mb))
            except Exception as e:  # noqa: BLE001
                self.err(f"arm: {e}")
        self.remote_ok = bool(lk.host_target(self.ctx))
        self.k = 0

    def round(self):
        boxes = [(c, sid) for sid, (c, _, _) in self.armed.items()]
        remote = self.remote_ok and self.k % 2 == 1
        self.k += 1
        since = lk.host_now(self.ctx) if remote else None
        stopped = pmap(lambda b: self.st.stop_box(b[0], b[1]), boxes, par=len(boxes))
        bad_stops = [{"sid": sid, "ok": False, "code": code, "error": f"stop {code}"}
                     for sid, _, code, _ in stopped if code not in (200, 202)]
        if bad_stops:
            self.stats["generator_invalid"] = {"lifecycle_failed": {
                "stops": [{"sid": sid, "ms": ms, "code": code, "t": t} for sid, ms, code, t in stopped],
                "starts": []}}
            self.add(tally(bad_stops))
            raise Skip("INVALID: resume storm stop incomplete; no resume burst over unconfirmed guests")
        unpublished = 0
        if remote:
            # Evict only what reached S3. The stop API returns before the upload; evicting then
            # deleted each box's only snapshot and every remote round cold-booted them all.
            sids = [sid for _, sid in boxes]
            done, failed = self.st.published(self.ctx, sids, since, timeout=600)
            missing = set(sids) - set(done)
            unpublished = len(missing)
            if missing or failed:
                self.stats["generator_invalid"] = {"publication_unproven": {
                    "requested": sids, "published": sorted(done), "failed": sorted(failed)}}
                raise Skip("INVALID: remote resume publication incomplete; no eviction or local substitute")
            self.st.evict(self.ctx, sids, proven=done)
        res = pmap(lambda b: self.st.start_box(b[0], b[1]), boxes, par=len(boxes))
        out = tally(res)
        started = {r.get("sid") for r in res if r.get("ok")}
        for sid, (c, sha, pid) in list(self.armed.items()):
            if sid not in started:  # shed or failed start: counted above; its state is checked once it runs
                continue
            try:
                lk.verify_state(c, sid, sha, pid, "aggressor resume")
            except Fail as e:
                out["errors"] += 1
                kind = e.category
                out["error_kinds"][kind] = out["error_kinds"].get(kind, 0) + 1
                self.stats.setdefault("state_probe_errors", []).append(
                    {"sid": sid, "failure_category": kind, "detail": str(e)[:300]})
                if isinstance(e, StateLoss):
                    self.stats.setdefault("state_lost", []).append(f"{sid}: {str(e)[:200]}")
                    try:
                        self.armed[sid] = (c, *lk.arm_state(c, sid, self.size(32, 128, 256)))
                    except Exception:  # noqa: BLE001
                        self.armed.pop(sid, None)
        out["remote"] = remote
        out["unpublished"] = unpublished
        return out


# ----------------------------------------------------------------------------- C3 stop storm (L6)

@register_aggressor("C3")
class StopStorm(_Boxes):
    """Boxes dirty their RAM, then all stop at once (snapshot write + upload), then start again
    so the next round can stop them (L6)."""
    name = "stop_storm"
    box_counts = (4, 12, 24)

    def after_setup(self):
        import checks_load_storms as st
        self.st = st

    def round(self):
        requested_mb = self.size(64, 512, 512)

        def dirty(b):
            c, sid = b
            mb = min(requested_mb, max(1, _shape(c)[1] // 4))
            code, rc, text = run(c, sid, f"head -c {mb}M /dev/urandom > /dev/shm/giga-dirty "
                                 "&& wc -c < /dev/shm/giga-dirty", timeout_ms=120000)
            return {"sid": sid, "mb": mb, "code": code, "rc": rc,
                    "verified": code == 200 and rc == 0 and text.strip() == str(mb << 20)}

        prepared = pmap(dirty, self.boxes)
        self.stats["dirty_memory_mb"] = sum(r["mb"] for r in prepared if r["verified"])
        failed = [r for r in prepared if not r["verified"]]
        if failed:
            for r in failed:
                if r["code"] not in (200, 429, 503):
                    self.err(f"dirty memory exec HTTP {r['code']}")
            self.stats["generator_invalid"] = {"dirty_failed": failed}
            raise Skip(f"INVALID: {len(failed)}/{len(prepared)} RAM fixtures were not dirtied; no stop storm measured")
        stopped = pmap(lambda b: self.st.stop_box(b[0], b[1]), self.boxes, par=len(self.boxes))
        stop_rows = [{"sid": sid, "ok": code in (200, 202), "code": code, "ms": ms, "t": t,
                      "error": None if code in (200, 202) else f"stop {code}"}
                     for sid, ms, code, t in stopped]
        ready = {r["sid"] for r in stop_rows if r["ok"]}
        starts = pmap(lambda b: self.st.start_box(b[0], b[1]),
                      [b for b in self.boxes if b[1] in ready], par=len(self.boxes))
        out = tally(stop_rows + starts)
        if any(not r["ok"] for r in stop_rows + starts):
            # A refused start leaves our guest stopped, not ready for the next dirty exec.
            # Preserve this round's real refusals/errors, then stop offering unproven load.
            self.stats["generator_invalid"] = {"lifecycle_failed": {"stops": stop_rows, "starts": starts}}
            self.add(out)
            raise Skip("INVALID: stop storm lifecycle incomplete; no next round over stopped/unconfirmed guests")
        return out


# ----------------------------------------------------------------------------- C4 fork storm (L11)

@register_aggressor("C4")
class ForkStorm(Aggressor):
    """One parent with a working set forks k children at once; children are deleted (L11)."""
    name = "fork_storm"

    def setup(self):
        import checks_load_storms as st
        self.st = st
        self.c = self.org()
        sid, code, why = mk(self.c, tag=self.name)
        if not sid:
            raise Skip(f"fork storm parent refused: {code} {why}")
        self.parent = sid
        mb = self.size(64, 256, 1024)
        ec, rc, out = run(self.c, sid, f"head -c {mb}M /dev/urandom > /root/giga-ws && sync && sha256sum /root/giga-ws | cut -c1-64",
                          timeout_ms=180000)
        if ec != 200 or len(out.strip()) != 64:
            raise Skip(f"fork storm parent working set: exec {ec} rc={rc}")
        self.sha = out.strip()

    def round(self):
        k = self.size(3, 10, 20)
        res = pmap(lambda _: self.st._fork(self.c, self.parent, self.sha), range(k), par=k)
        for r in res:
            if r.get("child"):
                rm(self.c, r["child"])
        return tally(res)

    def teardown(self):
        if getattr(self, "parent", None):
            rm(self.c, self.parent)


# ----------------------------------------------------------------------------- C5 cold template wave (L20)

@register_aggressor("C5")
class ColdTemplateWave(Aggressor):
    """Each round publishes a fresh template (unique data, so no host has its chunks) and a
    wave of creates from it lands at once — the cold path of a new template (L20)."""
    name = "cold_template_wave"

    def round(self):
        import checks_load_cp as cp
        c = self.org()
        name = f"giga-{c.run_id}-wave-{int(time.time())}".lower()
        b = cp._build(c, name)
        if b.get("error"):
            return {"ops": 1, "errors": 1, "error_kinds": {b["error"][:80]: 1}}
        n = self.size(3, 16, 24)

        def one(_):
            sid, code, why = mk(c, template=b["id"], tag=self.name)
            if not sid:
                return {"ok": False, "code": code, "error": f"create {code}: {why}"}
            ec, _, out = run(c, sid, "cat /etc/giga-build")
            rm(c, sid)
            return {"ok": ec == 200 and name in out, "code": ec, "error": None if name in out else "wrong template content"}
        res = pmap(one, range(n), par=n)
        cp._drop_template(c, b["id"])
        out = tally(res)
        out["build_ms"] = b.get("build_ms")
        return out


# ----------------------------------------------------------------------------- C6 tenant flood (L8)

@register_aggressor("C6")
class TenantFlood(_Boxes):
    """Other orgs at their write limits: an open loop of execs on their own boxes above the
    per-org limit (20/s sustained), plus a create/delete every few seconds (L8). The 429s it
    earns are the point; the victim's org must not feel them."""
    name = "tenant_flood"
    box_counts = (2, 8, 16)

    def round(self):
        rate = self.size(25, 30, 30) * max(1, len({id(c) for c, _ in self.boxes}))
        dur = 60.0
        lock = threading.Lock()
        i = [0]
        churn_i = [0]

        def op(n, _intended):
            with lock:
                c, sid = self.boxes[i[0] % len(self.boxes)]
                i[0] += 1
                if n % 40 == 39:
                    # The 40-arrival stride otherwise pins churn to one org for 2/8 boxes.
                    c = self.boxes[churn_i[0] % len(self.boxes)][0]
                    churn_i[0] += 1
            if n % 40 == 39:
                s2, code, why = mk(c, tag=self.name + "-churn")
                if s2:
                    rm(c, s2)
                return {"op": "create", "code": code if s2 is None else 200, "ok": bool(s2), "error": None if s2 else why}
            ec, rc, out = run(c, sid, "echo f")
            return {"op": "exec", "code": ec, "ok": ec == 200 and rc == 0 and out == "f\n"}
        rows = lk.OpenLoop(rate, dur, op, max_inflight=128).run()
        s = lk.summarize(rows, warmup_s=0)
        if s["harness_n"]:
            path = lk.load_dir(self.ctx, f"{self.name}-{self.stats['rounds']}-rows")
            lk.save_rows(rows, path)
            self.stats["generator_invalid"] = {"harness_n": s["harness_n"], "offered_n": s["offered_n"], "path": path}
            self.add({"ops": s["sent_n"], "ok": sum(v["ok"] for v in s["ops"].values()),
                      "shed": s["shed_n"], "errors": sum(v["error_n"] for v in s["ops"].values()),
                      "error_kinds": {k: v for o in s["ops"].values() for k, v in o["errors"].items()}})
            raise Skip(f"INVALID: generator saturated for {s['harness_n']}/{s['offered_n']} arrivals")
        return {"ops": sum(v["n"] for v in s["ops"].values()), "ok": sum(v["ok"] for v in s["ops"].values()),
                "shed": s["shed_n"], "errors": sum(v["error_n"] for v in s["ops"].values()),
                "error_kinds": {k: v for o in s["ops"].values() for k, v in o["errors"].items()}}


# ----------------------------------------------------------------------------- C7 stream firehose (L7)

@register_aggressor("C7")
class StreamFirehose(_Boxes):
    """Processes on other orgs' boxes print 100-byte lines fast, followed over SSE; every byte
    is sha-checked (L7)."""
    name = "stream_firehose"
    box_counts = (2, 8, 16)

    def round(self):
        import checks_load_cp as cp
        lines, per_tick = self.size(3000, 6000, 6000), 50

        def one(b):
            c, sid = b
            seed = hashlib.sha1(f"{sid}{time.time()}".encode()).hexdigest()[:8]
            try:
                h = cp._proc(c, sid, {"cmd": cp.emitter_cmd(lines, per_tick, seed)})
            except Fail as e:
                return {"ok": False, "error": f"start: {e}"[:120]}
            data, dropped, gaps, err = cp.read_sse(c, sid, h, time.time() + 120)
            if err:
                return {"ok": False, "error": f"stream: {err}"[:120]}
            ok = hashlib.sha256(data).hexdigest() == cp.expected_sha(lines, seed) and not dropped
            return {"ok": ok, "error": None if ok else f"stream bytes differ (dropped {dropped})"}
        return tally(pmap(one, self.boxes))


# ----------------------------------------------------------------------------- C8 API read saturation (L9)

@register_aggressor("C8")
class ReadSaturation(_Boxes):
    """An open loop of dashboard/SDK reads (list, get, usage, capacity) from other orgs (L9)."""
    name = "api_read_saturation"
    box_counts = (1, 4, 10)

    def round(self):
        rate = self.size(20, 100, 200)
        paths = []
        for c, sid in self.boxes:
            paths += [(c, "/v1/sandboxes"), (c, f"/v1/sandboxes/{sid}"), (c, f"/v1/sandboxes/{sid}/usage"), (c, "/v1/capacity")]

        def op(n, _intended):
            c, p = paths[n % len(paths)]
            code, _, _ = c.req("GET", p, timeout=30, retry_503=False, retry_429=False)
            return {"op": p.split("/")[-1] if "sbx_" not in p.split("/")[-1] else "get", "code": code}
        rows = lk.OpenLoop(rate, 60.0, op, max_inflight=256).run()
        s = lk.summarize(rows, warmup_s=0)
        if s["harness_n"]:
            path = lk.load_dir(self.ctx, f"{self.name}-{self.stats['rounds']}-rows")
            lk.save_rows(rows, path)
            self.stats["generator_invalid"] = {"harness_n": s["harness_n"], "offered_n": s["offered_n"], "path": path}
            self.add({"ops": s["sent_n"], "ok": sum(v["ok"] for v in s["ops"].values()),
                      "shed": s["shed_n"], "errors": sum(v["error_n"] for v in s["ops"].values()),
                      "error_kinds": {k: v for o in s["ops"].values() for k, v in o["errors"].items()}})
            raise Skip(f"INVALID: generator saturated for {s['harness_n']}/{s['offered_n']} arrivals")
        return {"ops": sum(v["n"] for v in s["ops"].values()), "ok": sum(v["ok"] for v in s["ops"].values()),
                "shed": s["shed_n"], "errors": sum(v["error_n"] for v in s["ops"].values()),
                "error_kinds": {k: v for o in s["ops"].values() for k, v in o["errors"].items()}}


# ----------------------------------------------------------------------------- C9 template build storm (L10)

@register_aggressor("C9")
class TemplateBuildStorm(Aggressor):
    """k concurrent from-spec builds in other orgs; every template is dropped after (L10)."""
    name = "template_build_storm"

    def round(self):
        import checks_load_cp as cp
        k = self.size(2, 6, 8)
        jobs = [(self.org(), f"giga-{self.ctx.run_id}-b{i}-{int(time.time())}".lower()) for i in range(k)]
        res = pmap(lambda j: (j[0], cp._build(j[0], j[1])), jobs, par=k)
        for c, b in res:
            if b.get("id"):
                cp._drop_template(c, b["id"])
        return tally([{"ok": not b.get("error"), "error": b.get("error")} for _, b in res])


# ----------------------------------------------------------------------------- C10 network (L12)

@register_aggressor("C10")
class NetworkSaturation(_Boxes):
    """Other orgs' boxes download over egress and serve large bodies through the edge at once (L12)."""
    name = "network"
    box_counts = (2, 8, 16)

    def box_template(self, c):
        return c.t.meta.get("net_template") or _tpl(c)

    def after_setup(self):
        import checks_deep_network as nw
        import checks_load_pressure as pr
        self.nw, self.pr = nw, pr
        self.urls = []
        for c, sid in self.boxes:
            try:
                g.put_file(c, sid, "/root/giga_dl.py", pr.DL.encode())
                nw._serve(c, sid, 8790, mark="agg")
                self.urls.append(nw._expose(c, sid, 8790, public=True)["url"])
            except Exception as e:  # noqa: BLE001
                self.err(f"setup: {e}")

    def round(self):
        mb = self.size(64, 200, 500)

        def egress(b):
            mbs, why = self.pr._egress(b[0], b[1], mb)
            return {"ok": mbs is not None, "error": None if mbs is not None else f"egress: {why}"}

        def ingress(url):
            c, h, body = self.nw._edge(g.url_with_path(url, f"big?n={(mb << 20) // 8}"), timeout=120)
            return {"ok": c == 200, "code": c, "error": None if c == 200 else f"edge {c}"}
        with cf.ThreadPoolExecutor(max(1, len(self.boxes) + len(self.urls) * 4)) as ex:
            fs = [ex.submit(egress, b) for b in self.boxes] + [ex.submit(ingress, u) for u in self.urls for _ in range(4)]
            return tally([f.result() for f in fs])


# ----------------------------------------------------------------------------- C11 file I/O (L13)

@register_aggressor("C11")
class FileIO(_Boxes):
    """Other orgs push and pull large files through the files API at once, sha-checked (L13)."""
    name = "file_io"
    box_counts = (2, 8, 16)

    def round(self):
        import checks_load_pressure as pr
        size = self.size(64, 200, 200) << 20
        stats, lock = {}, threading.Lock()
        res = pmap(lambda ib: pr._client(ib[1][0], ib[1][1], ib[0], size, stats, lock), list(enumerate(self.boxes)))
        verified = [r for r in res if r is not None]
        self.stats["verified_file_roundtrips"] = self.stats.get("verified_file_roundtrips", 0) + len(verified)
        for key in ("verified_upload_payload_bytes", "verified_download_payload_bytes"):
            self.stats[key] = self.stats.get(key, 0) + sum(r[key] for r in verified)
        out = tally([{"ok": r is not None, "error": None if r else "client failed"} for r in res])
        out["shed"] += sum((stats.get("refusals") or {}).values())
        for b in stats.get("bad", [])[:3]:
            self.stats.setdefault("bad", []).append(b)
        return out


# ----------------------------------------------------------------------------- C12 memory pressure (L14) — dangerous

@register_aggressor("C12")
class MemoryPressure(_Boxes):
    """Other orgs' guests touch 90% of their RAM until the host is at its committed ratio (L14).
    Opt-in (GIGA_CONTINUITY_DANGEROUS=1); host MemAvailable under 2 GiB kills the hogs at once."""
    name = "memory_pressure"
    dangerous = True
    needs_host = True
    box_counts = (2, 12, 24)
    box_shape = (2, 4096, 10)

    def round(self):
        import checks_load_pressure as pr
        pmap(lambda b: pr._hog(b[0], b[1], 90), self.boxes)
        end = time.time() + 90
        tripped = None
        while time.time() < end and not self.stop.is_set():
            avail = lk.host_run(self.ctx, "awk '/^MemAvailable:/{print int($2/1024)}' /proc/meminfo", timeout=20).strip()
            if avail.isdigit() and int(avail) < 2048:
                tripped = f"host MemAvailable {avail} MB"
                break
            self.stop.wait(5)
        pmap(lambda b: run(b[0], b[1], "pkill -f giga_hog.py; rm -f /root/hog.*"), self.boxes)
        out = tally([{"ok": pr._alive(c, s)} for c, s in self.boxes])
        if tripped:
            self.stats["brake"] = tripped
        return out


# ----------------------------------------------------------------------------- C13 disk pressure (L15) — dangerous

@register_aggressor("C13")
class DiskPressure(Aggressor):
    """The host data disk is filled to just under its guard for a minute, then released (L15).
    Opt-in; a host-side reaper deletes the filler even if this process dies."""
    name = "disk_pressure"
    dangerous = True
    needs_host = True

    def round(self):
        import checks_load_pressure as pr
        pr._arm_filler_reaper(self.ctx, minutes=10)
        try:
            d = pr._filler_to(self.ctx, self.size(88, 92, 92))
            self.stats["filled_pct"] = d.get("used_pct")
            self.stop.wait(60)
        finally:
            pr._filler_to(self.ctx, 0)
        return {"ops": 1, "ok": 1}


# ----------------------------------------------------------------------------- C14 CPU noisy neighbour (L4)

@register_aggressor("C14")
class NoisyNeighbour(_Boxes):
    """Other orgs' boxes spin every vCPU and rewrite their disks for a minute per round (L4)."""
    name = "noisy_neighbour"
    box_counts = (2, 2, 4)

    @property
    def box_shape(self):
        return (self.size(1, 4, 4), self.size(1024, 4096, 4096), 10)

    def round(self):
        cmd = ("for i in $(seq $(nproc)); do (timeout 60 sh -c 'while :; do :; done') & done; "
               "end=$(( $(date +%s) + 60 )); while [ $(date +%s) -lt $end ]; do "
               "dd if=/dev/zero of=/root/giga-noise.bin bs=1M count=256 conv=fsync status=none; done; wait; rm -f /root/giga-noise.bin; echo done")
        res = pmap(lambda b: run(b[0], b[1], cmd, timeout_ms=120000), self.boxes)
        return tally([{"ok": code == 200 and "done" in out, "code": code} for code, _, out in res])


# ----------------------------------------------------------------------------- C15–C20 faults (L17, L22)

def _cp_reachable(ctx):
    import chaos
    return chaos._local_cp(ctx) or bool(ctx.t.meta.get("cp_ssh"))


class _Fault(Aggressor):
    rounds_spaced_s = 60.0
    hold_s = 0.0

    def fault(self):
        raise NotImplementedError

    def round(self):
        f = self.fault()
        with f:
            if self.hold_s:
                self.stop.wait(self.hold_s)
        rep = f.report()
        self.stats.setdefault("faults", []).append({k: rep.get(k) for k in ("fault", "duration_s", "restored_ok", "restore_error")})
        return {"ops": 1, "ok": 1 if rep.get("restored_ok") else 0, "errors": 0 if rep.get("restored_ok") else 1,
                "error_kinds": {} if rep.get("restored_ok") else {f"{rep.get('fault')} restore failed": 1}}


@register_aggressor("C15")
class AgentRestartAgg(_Fault):
    name = "agent_restart"
    needs_host = True

    def fault(self):
        import chaos
        import loadmix as lm
        return chaos.AgentRestart(self.ctx, lm.hosts_of(self.ctx)[0])


@register_aggressor("C16")
class CpDeployAgg(_Fault):
    name = "cp_bluegreen"
    rounds_spaced_s = 90.0

    def setup(self):
        if not _cp_reachable(self.ctx):
            raise Skip("a CP deploy needs the CP box (bench / lane: local CP or meta.cp_ssh)")

    def fault(self):
        import chaos
        return chaos.CpBlueGreen(self.ctx, hold_s=self.size(20, 30, 60))


@register_aggressor("C17")
class S3DegradeAgg(_Fault):
    name = "s3_degrade"
    needs_host = True
    hold_s = 60.0

    def fault(self):
        import chaos
        return chaos.S3Degrade(self.ctx, duration_s=180)


@register_aggressor("C18")
class DbLatencyAgg(_Fault):
    name = "db_latency"
    hold_s = 60.0

    def setup(self):
        if not _cp_reachable(self.ctx):
            raise Skip("DB latency is injected on the CP box (bench / lane only)")

    def fault(self):
        import chaos
        return chaos.DbLatency(self.ctx, duration_s=120)


@register_aggressor("C19")
class LinkDropAgg(_Fault):
    name = "cp_link_drop"
    needs_host = True
    rounds_spaced_s = 90.0

    def fault(self):
        import chaos
        return chaos.CpLinkDrop(self.ctx, duration_s=30)


@register_aggressor("C20")
class HostUpgradeRollAgg(_Fault):
    """The deploy-hosts roll mechanics on a live host: swap the CH binary by rename (same build:
    running VMs keep their inode) and restart the host-agent, as infra/deploy-hosts.sh +
    deploy-ch.sh do. It exercises the roll, not a version change."""
    name = "host_upgrade_roll"
    needs_host = True
    rounds_spaced_s = 120.0

    def fault(self):
        import chaos
        import loadmix as lm
        host = lm.hosts_of(self.ctx)[0]
        ch = "/usr/local/bin/cloud-hypervisor"
        lm.ssh(host, f"sudo -n cp -p {ch} {ch}.giga-roll && sudo -n mv -f {ch}.giga-roll {ch}", timeout=60)
        return chaos.AgentRestart(self.ctx, host)


def available():
    """{col: adapter name} of everything registered here."""
    return {k: v.name for k, v in sorted(lk.AGGRESSORS.items())}
