"""gpu_sandbox_e2e.py against a stubbed control plane, host and guest: a good one passes, and every
broken one is reported as broken. python3 -m unittest verify/test_gpu_sandbox_e2e.py"""
import contextlib, io, json, os, re, shutil, subprocess, sys, tempfile, threading, time, unittest
from unittest import mock
import urllib.response
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import gpu_sandbox_e2e as e2e



class Clock:
    """Waiting takes no time: every wait of the script only moves this on."""
    now = 1.8e9

    def time(self):
        return self.now

    def sleep(self, s):
        self.now += s


clock = e2e.time = Clock()
digest = e2e.lcg_digest
e2e.lcg_digest = lambda seed, rounds: digest(seed, rounds, 16)   # the full size takes a second
CARDS = ["GPU-00000000-0000-0000-0000-00000000000%d" % i for i in (1, 2)]

BDFS, MODEL, ALL = ["0000:01:00.0", "0000:02:00.0"], "10de:2c3a", {"scrub", "limit", "price", "torch"}
THEIRS, NEAR = "sbx_SOMEONEELSES0000000000", "sbx_THEIRSTOONEARNAME00000"


class Cloud:
    """Two GPUs, a control plane, a host and its guests. `broken` names what goes wrong."""
    def __init__(self, broken="", without=()):
        self.has, self.own, self.tier, self.gpu_cost = ALL - set(without), None, 2 if broken == "limit is the host" else 8, 1.5
        self.journal, self.drilled, self.job = [], set(), None
        self.broken, self.box, self.n, self.deleted, self.killed, self.agent = broken, {}, 0, [], [], 100
        self.nonce = ""
        self.keys, self.vms, self.leaked, self.theirs = {}, {}, {}, [THEIRS]   # leaked: card → whose stop or death kept it
        self.box[THEIRS] = {"id": THEIRS, "name": "theirs", "state": "running", "cards": [], "pid": 7}

    def free(self):
        used = [c for b in self.box.values() if b["state"] == "running" for c in b["cards"]]
        return [c for c in CARDS if c not in used and c not in self.leaked and c not in self.drilled]

    def cap(self):
        return self.own or self.tier

    def over(self, gpus):
        return "limit" in self.has and 2 - len(self.drilled) - self.idle() + gpus > self.cap()

    def idle(self):
        return 2 - len(self.drilled) - sum(len(b["cards"]) for b in self.box.values() if b["state"] == "running")

    def boot(self, b, gpus):
        self.leaked = {c: o for c, o in self.leaked.items() if o != b["id"]}   # as the host agent: a claim first releases its owner's
        cards = CARDS[:gpus] if self.broken == "same card" or (self.broken == "same card after restart" and self.agent > 100 and not self.killed) else self.free()[:gpus]
        if self.broken == "drill card handed out" and self.drilled:
            cards = sorted(self.drilled)
        b.update(cards=cards, state="running" if len(cards) == gpus else "failed-start", pid=1000 + self.n)
        self.n += 1
        self.vms[b["id"]] = b["pid"]

    def lost(self, b):   # what a VM that is gone leaves behind
        self.vms.pop(b["id"], None)
        clock.sleep(5)
        for c in b["cards"][1:] if self.broken == "one card not scrubbed" else b["cards"]:
            r = {"ok": self.broken != "scrub not ok", "uuid": c, "coverage_pct": 50 if self.broken == "scrub half" else 97.5, "ms": 900}
            if self.broken == "no receipt" or "scrub" not in self.has or self.broken == "receipt too old" and len(b["cards"]) == 2 and self.nonce:
                continue
            where = "" if self.broken == "receipt by uuid" else BDFS[CARDS.index(c)]
            self.journal.append((clock.now, f"[gpu] {where} scrubbed {json.dumps(r)} in {{x}}"))
        clock.sleep(5)

    def api(self, method, path, body, key=None):
        """The create of a key seen before answers with its sandbox."""
        if (method, path) == ("POST", "/v1/sandboxes"):
            assert key and self.keys.setdefault(key, [body, None])[0] == body
            if self.keys[key][1] in self.box:
                return 200, {"id": self.keys[key][1], "replayed": True}
            before = set(self.box)
            answer = self.answer(method, path, body)
            made = [i for i in set(self.box) - before if i not in self.theirs]
            self.keys[key][1] = made[0] if made else None
            return answer
        return self.answer(method, path, body)

    def answer(self, method, path, body):
        path, br = path.split("?")[0], self.broken
        if path == "/v1/gpu/capacity":
            up = 2 if br == "drill still counted" else 2 - len(self.drilled)
            price = {"unpriced": None, "unpriced costs": 0, "price is text": "1.50"}.get(br, 1.5)
            models = [{"type": "h100" if br == "no price for the model" else "rtx-pro-4500", "price_usd_hour": price}]
            return 200, {"gpuTotal": up, "gpuFree": self.idle(), **({"models": models} if "price" in self.has else {})}
        if path == "/v1/auth/orgs/quota":
            used = 0 if br == "limit counts nothing" else 2 - len(self.drilled) - self.idle()
            gpus = {"gpus": {"used": used} if br == "limit without a cap" else {"used": used, "cap": self.cap()}}
            return 200, {"pool": {"cpu": {"used": 1, "cap": 9}, **(gpus if "limit" in self.has else {})}}
        if path == "/v1/auth/me":
            return 200, {"orgId": "org1"}
        if path == "/v1/templates":
            return 200, [{"name": "cuda"}, {"name": "cuda-pytorch" if br == "template by plain name" else "cuda-pytorch-2.1-ab", "state": "building" if br == "template not ready" else "ready"}] if "torch" in self.has else []
        if path == "/v1/billing/usage":
            return 200, {"by_event": {} if br == "org is not charged" else {"sandbox.uptime/gpu": {"units": 1e9, "micros": 5, "rows": 1}}}
        if path == "/internal/admin/config.json":
            return 200, {"config": [] if br == "override unreadable" else [{"key": "limits.org_overrides", "value": {"org1": {"maxTotalGpus": self.own}} if self.own else {}}]}
        if path == "/internal/admin/org-overrides/org1":
            assert method == "PATCH"
            if br == "limit cannot be set":
                return 400, {"error": "field is not patchable"}
            if "set" in body:
                self.own = body["set"]["maxTotalGpus"]
            elif br != "limit stays":
                assert body == {"unset": ["maxTotalGpus"]}
                self.own = None
            return 200, {"ok": True}
        if path == "/internal/admin/hosts.json":
            gpus = [{"bdf": b, "model": MODEL, **({"state": "quarantined", "why": "reset: no" if br == "drill for another reason" else "memory scrub: exit status 1"}
                     if self.drilled and (CARDS[i] in self.drilled or br == "drill marks both") and br != "drill not quarantined" else {"state": "free"})} for i, b in enumerate(BDFS)]
            return 200, [{"id": "h0", "state": "ready", "metadata": {}}, {"id": "h1", "state": "ready", "metadata": {"gpus": gpus}}]
        if path == "/v1/sandboxes" and method == "GET":
            return 200, list(self.box.values())
        if path == "/v1/sandboxes":
            if br == "near name" and NEAR not in self.box:   # someone else's, whose name starts like ours
                self.box[NEAR] = {"id": NEAR, "name": body["name"] + "x", "state": "running", "cards": [], "pid": 8}
                self.theirs.append(NEAR)
            if br in ("their metadata", "their odd metadata"):   # anyone can write these
                self.box[THEIRS]["metadata"] = {"clonedFrom": f"sbx_{0:022d}" if br == "their metadata" else {"a": [1]}, "forkedFrom": [2]}
            if br in ("their id in a 409", "their id in a 201"):
                return int(br[-3:]), {"id": THEIRS, "code": "conflict"}
            if br == "504 on create":
                return 504, None
            if br == "lost create" and self.n and NEAR not in self.box:
                self.box[NEAR] = {"id": NEAR, "name": body["name"], "state": "running", "cards": [], "pid": 8}   # theirs, by the same name
                self.theirs.append(NEAR)
                self.box[f"sbx_{self.n:022d}"] = {"id": f"sbx_{self.n:022d}", "name": body["name"], "state": "running", "cards": [], "pid": 5}
                self.n += 1
                return 504, None
            kind = body.get("gpu_type")
            if kind not in (None, "rtx-pro-4500", MODEL) and not (br == "bogus type accepted" and kind == "no-such-gpu") and not (br == "other model accepted" and kind != "no-such-gpu"):
                return 400, {"code": "bad_request"} if br == "bogus type unnamed" else {"code": "gpu_type_unavailable", "valid_gpu_types": [] if br in ("no valid types", "mixed host") else ["rtx-pro-4500"]}
            if self.over(body["gpus"]) and not (br == "limit not on create" and self.own):
                return 429, {"code": "pool_exceeded", "resource": "cpu" if br == "limit names cpu" else "gpus"}
            if self.idle() < body["gpus"]:
                return 503, ({"code": "shutting_down"} if br == "other 503" else {"code": "capacity", "resource": "gpu", "id": THEIRS} if br == "their id in a 503" else {"code": "capacity", "resource": "gpu"})
            b = {"id": f"sbx_{self.n:022d}", "name": body["name"], "gpus": body["gpus"], "gone": 0, "gpuType": None if br == "type dropped" else kind, "born": clock.now}
            self.boot(b, body["gpus"])
            if br == "empty id":
                return 201, {"id": "", "state": "running"}
            self.box[b["id"]] = b
            if br == "failed start":
                b["state"] = "failed-start"
            return 201, {"id": b["id"], "state": "provisioning"}
        sid, op = (re.match(r"/v1/sandboxes/([^/]+)/?(.*)", path).groups())
        b = self.box.get(sid)
        if not b:
            return 404, {"code": "sandbox_not_found"}
        if method == "DELETE":
            self.deleted.append(sid); del self.box[sid]
            if br == "name reused" and NEAR not in self.box:   # someone takes the name as soon as it is free
                self.box[NEAR] = {"id": NEAR, "name": b["name"], "state": "running", "cards": [], "pid": 8}
                self.theirs.append(NEAR)
            if br != "delete leaves the vm":
                self.lost(b)
            return 200, {}
        if op == "":
            return 200, b
        if op == "usage":
            self.n += 1
            secs = 5 if br == "no usage" else 5 + round(clock.now - b["born"])
            cost = {"cpu": .01, "gpu": secs / 3600 * (1.5 if "price" in self.has else 0)}
            if br in ("gpu is free", "unpriced"):
                cost["gpu"] = 0
            if br == "charged twice":
                cost["gpu"] *= 2
            return 200, {"gpu_seconds": secs, "gpu_hours": 0 if br == "no gpu_hours" else round(secs / 3600, 4), "cost_breakdown_usd": cost,
                         "cost_usd": .01 if br == "gpu not in the total" else sum(cost.values())}
        if op == "stop" and not body:
            b["state"] = "stopped"
            if br == "stop leaks a gpu":
                self.leaked = {c: sid for c in b["cards"]}
            if br != "stop leaves the vm":
                self.lost(b)
            return 202, {}
        if op == "start":
            if br == "start fails":
                return 503, {"code": "capacity"}
            if self.over(b["gpus"]) and br != "limit not on start":
                if br == "refused start runs":
                    self.boot(b, b["gpus"])
                return 429, {"code": "pool_exceeded", "resource": "gpus"}
            if br == "type lost on start":
                b["gpuType"] = None
            self.boot(b, b["gpus"]); return 202, {}
        if op == "exec":
            return self.exec(b, body["cmd"])
        if op == "clone" and br in ("clone works", "clone's answer is lost"):
            c = {"id": f"sbx_{self.n:022d}", "name": "copy", "gpus": 1, "metadata": {"clonedFrom": sid}}
            self.boot(c, 1); self.box[c["id"]] = c; self.theirs.append(c["id"])   # not provably ours: left, and reported
            return (201, {"id": c["id"], "cloned_from": sid}) if br == "clone works" else (504, None)
        return 409, {"code": "gpu_unsupported"}

    def exec(self, b, cmd):
        br, out = self.broken, ""
        if br == "504 on exec":
            return 504, None
        if br == "no exit code":
            return 200, {"result": {"stdout": "x", "stderr": ""}}
        if br == "exec error":
            return 200, {"error": "agent gone"}
        ok = lambda s: (200, {"result": {"stdout": s, "stderr": "", "exit_code": 0}})
        if cmd == e2e.READY:
            return ok("nvidia-uvm did not load\n" if br == "driver not ready" else "ok\n")
        if cmd == ["sh", "-c", "cat /root/job.rc 2>/dev/null || true"]:
            return ok("1\n" if br == "torch crashes" else "0\n")
        if cmd == ["cat", "/root/job.out"]:
            return ok("Traceback: no kernel image\n" if br == "torch crashes" else "a warning\n" + json.dumps(self.job) + "\n")
        if cmd[0] == "nvidia-smi":
            return ok("" if br == "empty nvidia-smi" else "".join(f"{c}, NVIDIA X, 32000, 595.1\n" for c in b["cards"]))
        if not isinstance(cmd, list) or cmd[0] != "python3":
            return ok("")
        code, args = cmd[2], cmd[3:]
        if code == e2e.SEE:
            return ok("" if br == "no device" else " ".join("10de:2330" if br == "mixed host" and c == CARDS[1] or br == "wrong model" and b["gpuType"] else MODEL for c in b["cards"]) + "\n")
        if code == e2e.JOB:
            assert args[0] == e2e.TORCH
            n = {"torch sees nothing": 0, "torch sees one": 1}.get(br, len(b["cards"]))
            self.job = {"torch": "2", "cuda": "12", "available": n > 0, "count": n, "cpu": "aa",
                        "cards": [{"device": "cpu" if br == "torch stays on the cpu" else f"cuda:{i}", "name": "X", "product": "bb" if br == "torch is wrong" and i else "aa"} for i in range(n)]}
            return ok("")
        if "/root/kept" in code:
            if args:
                b["kept"] = args[0]
            return ok("" if args else ("lost" if br == "disk lost" else b["kept"]) + "\n")
        if code == e2e.HOLD:
            args = args[1:]
        if args[0] == "compute":
            alone, both = (e2e.lcg_digest(int(args[1]), r) for r in (1000003, 11))
            if br == "wrong answer":
                both = alone
            if br == "wrong answer on one":
                alone = both
            return ok(json.dumps({"gpus": [] if br == "no cuda device" else [{"uuid": c, "name": "X", "ms": 1, "alone": alone, "together": both} for c in b["cards"]],
                                  "busy_at_once": True, "rounds": 11}))
        rows, size = [], (10 if br == "low coverage" else 99) << 20
        for c in b["cards"]:
            r = {"uuid": c, "total": 100 << 20, "bytes": size, "records": size // 16, "marked": 0, "placed": 0, "nonzero": 0}
            if args[0] != "scan":
                r["marked"] = r["placed"] = r["records"] - (1 if br == "bad write" else 0)
                self.nonce = args[1]
            elif br == "residue" and self.nonce == args[1]:
                r["marked"] = 3
            rows.append(r)
        return ok(json.dumps(rows))

    def host(self, script, *args, **_):
        if script == e2e.SCRUB:
            return json.dumps({"now": clock.now, "command": "/x/scrub" if self.broken == "own scrub" else "", "builtin": "scrub" in self.has})
        if script == e2e.DRILL:
            self.agent += 1
            if args[0] == "break":
                self.drilled = set(CARDS) if self.broken == "drill takes both" else {CARDS[BDFS.index(args[1])]}
            elif self.broken != "drill not undone":
                self.drilled = set()
            return ""
        if not args:
            if script.startswith("journalctl"):
                since = int(re.search(r"--since @(\d+)$", script)[1])
                return "" if self.broken == "own scrub" else "\n".join(["[gpu] other line {"] + [l for t, l in self.journal if t >= since])
            if "id -u" in script:
                return "0 active"
            if "restart" in script:
                self.agent += 1
            return str(self.agent) if "MainPID" in script else "active"
        sid, op = args[0], args[1]
        assert script == e2e.VMM and sid not in self.theirs
        if op == "gone":
            return json.dumps([{"pid": self.vms[sid]}] if sid in self.vms else [])
        b = self.box[sid]
        if op == "kill":
            self.killed.append(sid); self.lost(b); b.update(state="failed-start")
            if self.broken == "kill leaks a gpu":
                self.leaked = {c: sid for c in b["cards"]}
        elif self.broken == "other host":
            raise e2e.Bad(f"on the host, exit 1: 0 hypervisors for {sid}, want exactly 1")
        return json.dumps({"pid": b["pid"], "start": "1", "gpus": [f"0000:0{CARDS.index(c) + 1}:00.0" for c in b["cards"]]})


def run(broken="", strict=True, host=True, interrupt=False, without=(), drill=False, **env):
    cloud = Cloud(broken, without)

    def urlopen(req, timeout):
        """The control plane without a socket: a run makes thousands of requests, and each would leave a closed connection behind."""
        path = req.full_url.removeprefix("http://cp")
        if req.get_header("Authorization") != ("Bearer admin" if path.startswith("/internal/") else "Bearer k"):
            raise AssertionError("the wrong token")
        with lock:
            code, b = cloud.api(req.method, path, json.loads(req.data or b"{}"), req.get_header("Idempotency-key"))
            raw = io.BytesIO(b"<html>gateway timeout</html>" if b is None else json.dumps(b).encode())
        if code >= 400:
            raise e2e.urllib.error.HTTPError(req.full_url, code, "", {}, raw)
        return e2e.urllib.response.addinfourl(raw, {}, req.full_url, code)
    lock = threading.Lock()
    r = e2e.Run({"PT_API_URL": "http://cp", "PT_API_KEY": "k", "PT_GPU_TPL": "cuda", "PT_GPU_HOST": "x" if host else "", "PT_ADMIN_TOKEN": "admin", **env}, strict, drill)
    r.on_host = cloud.host
    if interrupt == "create":   # the sandbox is made, and the script never sees the answer
        api = r.api

        def cut(method, path, *a, **k):
            v = api(method, path, *a, **k)
            if (method, path) == ("POST", "/v1/sandboxes"):
                r.api = api
                raise KeyboardInterrupt
            return v
        r.api = cut
    elif interrupt:
        r.unsupported = e2e.interrupted
    out, keep = io.StringIO(), {s: e2e.signal.getsignal(s) for s in (e2e.signal.SIGINT, e2e.signal.SIGTERM, e2e.signal.SIGHUP)}
    with contextlib.redirect_stdout(out), mock.patch.object(e2e.urllib.request, "urlopen", urlopen):
        rc = r.main()
    [e2e.signal.signal(s, h) for s, h in keep.items()]
    return rc, r, out.getvalue(), cloud


class Script(unittest.TestCase):
    def clean(self, cloud):
        self.assertEqual(list(cloud.box), cloud.theirs, "only its own sandboxes, and all of them, are deleted")

    def test_a_good_host_passes(self):
        rc, r, out, cloud = run()
        self.assertEqual((rc, r.n["FAIL"], r.n["SKIPPED"], r.n["INCONCLUSIVE"]), (0, 0, 0, 0), out)
        self.assertGreater(r.n["PASS"], 130)
        self.assertEqual(r.n["NOT HERE"], 0, out)
        self.assertTrue(out.endswith("RESULT: PASSED\n"), out)
        self.assertEqual((cloud.own, r.undo), (None, {}))
        self.assertEqual(len(cloud.killed), 1)
        self.clean(cloud)

    def test_what_is_broken_is_never_a_pass(self):
        for broken, word in {
            "504 on create": "HTTP 504", "empty id": "id ''", "failed start": "failed-start", "504 on exec": "HTTP 504",
            "no exit code": "no exit code", "exec error": "no exit code", "driver not ready": "nvidia-uvm did not load",
            "no device": "exactly 1 GPU", "empty nvidia-smi": "nvidia-smi answered ''", "no cuda device": "same 1 GPU",
            "wrong answer": "at the same time: right answers", "wrong answer on one": "right answer in", "same card": "another card",
            "other host": "0 hypervisors", "other 503": "resource gpu", "disk lost": "disk is intact", "start fails": "/start → HTTP 503",
            "no usage": "GPU-seconds", "bogus type accepted": "no-such-gpu → 400", "bogus type unnamed": "no-such-gpu → 400",
            "no valid types": "is among the valid types", "other model accepted": "a real model that is not here", "type dropped": "the sandbox says so",
            "type lost on start": "started again with gpu_type", "wrong model": "created with gpu_type",
            "no receipt": "scrubbed each of the 2 GPUs", "receipt too old": "scrubbed each of the 2 GPUs", "one card not scrubbed": "scrubbed each of the 2 GPUs",
            "scrub not ok": "no scrub that failed", "scrub half": "no scrub that failed",
            "template not ready": "is not ready: ['building']", "torch sees nothing": "is_available()", "torch sees one": "device_count() is 2",
            "torch stays on the cpu": "multiplied on every one", "torch is wrong": "to the bit", "torch crashes": "no kernel image",
            "no price for the model": "not one price", "price is text": "is '1.50'", "unpriced costs": "costs nothing", "gpu is free": "GPU-seconds at $1.5/h",
            "charged twice": "GPU-seconds at $1.5/h", "gpu not in the total": "sum of its parts", "no gpu_hours": "gpu_hours is", "org is not charged": "charges sandbox.uptime/gpu",
            "limit counts nothing": "counts the one GPU", "limit not on create": "a create over the limit", "limit not on start": "a start over the limit",
            "refused start runs": "is still stopped", "limit names cpu": "a create over the limit", "limit cannot be set": "not patchable", "limit stays": "STILL CHANGED", "override unreadable": "could not be read", "residue": "PT_GPU_SCRUB_CMD", "lost create": "HTTP 504",
            "their id in a 409": "HTTP 409", "their id in a 201": "HTTP 201", "their id in a 503": "resource gpu",
            "stop leaves the vm": "is left after its stop", "delete leaves the vm": "is left after its delete",
            "kill leaks a gpu": "is failed-start", "stop leaks a gpu": "is failed-start", "same card after restart": "another card (UUID), which works",
            "clone works": "clone {} → 409", "clone's answer is lost": "clone {} → 409",
        }.items():
            with self.subTest(broken):
                rc, r, out, cloud = run(broken)
                self.assertNotEqual(rc, 0, out)
                self.assertGreater(r.n["FAIL"], 0, out)
                self.assertRegex(out, r"✗.*" + re.escape(word))
                self.assertNotIn("RESULT: PASSED", out)
                self.clean(cloud)
                if broken.startswith("clone"):
                    self.assertIn("by hand", out)
                if broken in ("504 on create", "empty id"):
                    self.assertEqual((cloud.killed, r.n["PASS"]), ([], 1), out)

    def test_a_limit_that_cannot_be_read_stops_the_run(self):
        rc, _, out, cloud = run("limit without a cap")
        self.assertEqual((rc, cloud.deleted), (2, []), out)
        self.assertIn("pool.gpus is {'used': 0}", out)

    def test_a_limit_as_high_as_the_host_answers_before_its_capacity(self):
        rc, r, out, _ = run("limit is the host")
        self.assertEqual((rc, r.n["FAIL"]), (0, 0), out)
        self.assertIn("one GPU over the organization's limit of 2 → 429", out)
        cloud = Cloud(); cloud.tier = 1
        with mock.patch(__name__ + ".Cloud", lambda *a: cloud):
            rc, _, out, _ = run()
        self.assertEqual((rc, cloud.deleted), (2, []), out)
        self.assertIn("raise its maxTotalGpus", out)

    def test_an_override_of_the_organization_is_put_back(self):
        for interrupt in (False, True):
            cloud = Cloud(); cloud.own = 5

            def ask(r, *a, real=e2e.Run.ask, **k):
                if interrupt and cloud.own == 1:   # the first create under the lowered limit
                    raise KeyboardInterrupt
                return real(r, *a, **k)
            with mock.patch(__name__ + ".Cloud", lambda *a: cloud), mock.patch.object(e2e.Run, "ask", ask):
                rc, r, out, _ = run()
            self.assertEqual((rc, cloud.own, r.undo), (2 if interrupt else 0, 5, {}), out)
            self.clean(cloud)

    def test_what_does_not_exist_is_named_and_fails_nothing(self):
        for without, broken, word in ((["scrub"], "", "the memory scrub between tenants"), (["limit"], "", "the organization's GPU limit"), (["price"], "", "GPU pricing"),
                                      (["torch"], "", "PyTorch"), ([], "own scrub", "the scrub's receipt"), ([], "unpriced", "GPU pricing")):
            with self.subTest(word, broken=broken):
                rc, r, out, _ = run(broken, without=without)
                self.assertEqual((rc, r.n["FAIL"], r.n["SKIPPED"], r.n["NOT HERE"]), (0, 0, 0, 1), out)
                self.assertRegex(out, r"RESULT: PASSED, without " + re.escape(word) + r" \(")
        rc, r, out, _ = run(without=ALL)
        self.assertEqual((rc, r.n["NOT HERE"]), (0, 4), out)
        rc, _, out, _ = run(without=["torch"], PT_GPU_PYTORCH_TPL="mine")   # one that was asked for by name must be there
        self.assertEqual(rc, 1, out)
        self.assertIn("template mine is not ready: there is none", out)

    def test_what_exists_and_was_not_tested_fails_a_strict_run(self):
        for broken, env, word in (("", {"PT_ADMIN_TOKEN": ""}, "PT_ADMIN_TOKEN is not set"), ("mixed host", {}, "this host mixes 10de:2330 10de:2c3a")):
            for strict in (True, False):
                rc, r, out, _ = run(broken, strict=strict, without=["price"], **env)
                self.assertEqual((rc, r.n["FAIL"], r.n["SKIPPED"]), (int(strict), 0, 1), out)
                self.assertIn(word, out)

    def test_a_receipt_may_name_its_card_by_uuid(self):
        self.assertEqual(run("receipt by uuid")[0], 0)

    def test_the_pytorch_template_is_found_with_or_without_its_version(self):
        for broken in ("", "template by plain name"):
            rc, _, out, _ = run(broken)
            self.assertEqual(rc, 0, out)
            self.assertRegex(out, r"✓.*to the bit")

    def test_usage_needs_no_host(self):
        rc, r, out, cloud = run(host=False, strict=False)
        self.assertEqual((rc, r.n["FAIL"]), (0, 0), out)
        self.assertRegex(out, r"✓.* GPU-seconds \(")
        self.assertRegex(out, r"✓.* a start over the limit")
        self.clean(cloud)
        rc, _, out, _ = run("no usage", host=False, strict=False)
        self.assertEqual(rc, 1, out)

    def test_the_quarantine_drill(self):
        rc, r, out, cloud = run(drill=True)
        self.assertEqual((rc, r.n["FAIL"], cloud.drilled), (0, 0, set()), out)
        self.assertIn("counts 1 of 2 GPUs", out)
        for broken, word in {"drill not quarantined": "quarantined: not within", "drill takes both": "one GPU short: not within", "drill card handed out": "a sandbox gets another card", "drill marks both": "no other card is quarantined", "drill still counted": "one GPU short: not within",
                             "drill for another reason": "the reason is its scrub", "drill not undone": "GPUs free: not within"}.items():
            with self.subTest(broken):
                rc, r, out, cloud = run(broken, drill=True)
                self.assertEqual(rc, 1, out)
                self.assertRegex(out, r"✗.*" + re.escape(word))
                self.assertEqual(cloud.drilled == set(), broken != "drill not undone")
                self.clean(cloud)
        self.assertEqual(run(drill=True, PT_ADMIN_TOKEN="")[0], 2)
        self.assertEqual(run(drill=True, host=False, strict=False)[0], 2)

    def on_a_host(self, d, script, *args):
        """A host script for real, with its files under d and a systemctl that writes down its calls."""
        os.makedirs(d + "/bin", exist_ok=True)
        with open(d + "/bin/systemctl", "w") as f:
            f.write(f'#!/bin/sh\necho "$*" >> {d}/calls\n[ "$1" = show ] && echo 4242\nexit 0\n')
        os.chmod(d + "/bin/systemctl", 0o755)
        env = {**os.environ, "PT_ROOT": d, "PATH": d + "/bin:" + os.environ["PATH"]}
        return subprocess.run([sys.executable, "-c", script, *args], capture_output=True, text=True, env=env)

    def test_the_drill_fails_one_card_and_leaves_nothing(self):
        for real in ("operator's", "built in", ""):
            with self.subTest(real), tempfile.TemporaryDirectory() as d:
                os.makedirs(d + "/proc/4242"); os.makedirs(d + "/usr/local/sbin")
                path = {"operator's": d + "/my scrub", "built in": d + "/usr/local/sbin/pt-gpu-scrub"}.get(real)
                if path:
                    with open(path, "w") as f:
                        f.write("#!/bin/sh\necho real $1\n")
                    os.chmod(path, 0o755)
                with open(d + "/proc/4242/environ", "w") as f:
                    f.write("A=b\0" + (f"PT_GPU_SCRUB_CMD={path}\0" if real == "operator's" else ""))
                seen = json.loads(self.on_a_host(d, e2e.SCRUB).stdout)
                self.assertEqual((seen["command"], seen["builtin"]), (path if real == "operator's" else "", real == "built in"))
                before = {os.path.join(at, f) for at, _, fs in os.walk(d) for f in fs}
                r = self.on_a_host(d, e2e.DRILL, "break", BDFS[0])
                self.assertEqual(r.returncode, 0, r.stderr)
                drill = d + "/usr/local/sbin/pt-gpu-scrub-drill"
                with open(drill) as f:   # the built-in one is at its real path, not under d
                    text = f.read().replace("exec /usr/local/sbin/", f"exec {d}/usr/local/sbin/")
                with open(drill, "w") as f:
                    f.write(text)
                got = [subprocess.run([drill, b], capture_output=True, text=True) for b in BDFS]
                self.assertEqual([(g.returncode, g.stdout) for g in got], [(1, "quarantine drill\n"), (0, f"real {BDFS[1]}\n" if real else "")])
                with open(d + "/run/pt-gpu-drill.env") as f:
                    self.assertEqual(f.read(), "PT_GPU_SCRUB_CMD=/usr/local/sbin/pt-gpu-scrub-drill\n")
                with open(d + "/run/systemd/system/platinum-host-agent.service.d/zz-gpu-drill.conf") as f:
                    self.assertEqual(f.read(), "[Service]\nEnvironmentFile=/run/pt-gpu-drill.env\n")
                for _ in range(2):
                    self.assertEqual(self.on_a_host(d, e2e.DRILL, "mend").returncode, 0)
                with open(d + "/calls") as f:
                    self.assertEqual(f.read().splitlines()[-6:], ["daemon-reload", "restart platinum-host-agent"] * 3)
                self.assertEqual({os.path.join(at, f) for at, _, fs in os.walk(d) for f in fs}, before)

    def test_receipts(self):
        good = '{"ok": true, "coverage_pct": 97}'
        self.assertEqual([r for _, r in e2e.receipts(f"a {{b}} {good} c\n{{\n{{\"ok\": true}}\nx{good}")], [json.loads(good)] * 2)

    def test_the_names_come_from_the_control_plane(self):
        self.assertEqual(e2e.gpu_names()[MODEL], "rtx-pro-4500")
        with mock.patch.object(e2e, "MODELS", "/nowhere"), self.assertRaises(e2e.Bad):
            e2e.gpu_names()

    def test_memory_that_was_not_covered_is_inconclusive(self):
        for broken in ("bad write", "low coverage"):
            rc, r, out, _ = run(broken)
            self.assertEqual((rc, r.n["FAIL"]), (1, 0), out)
            self.assertGreater(r.n["INCONCLUSIVE"], 0)
            self.assertNotIn("✓\033[0m tenant B", out)

    def test_a_skip_is_a_failure_only_when_strict(self):
        self.assertEqual(run(host=False, strict=False)[0], 0)
        self.assertEqual(run(host=False)[0], 2)

    def test_a_name_that_starts_like_ours_is_not_ours(self):
        for broken, want in (("their odd metadata", 0), ("their metadata", 1)):
            rc, r, out, cloud = run(broken)
            self.assertEqual((rc, r.n["FAIL"], r.n["INCONCLUSIVE"]), (want, 0, want), out)
            self.assertEqual(f"{THEIRS} says it is a copy" in out, bool(want), out)
            self.assertNotIn(THEIRS, cloud.deleted)
            self.clean(cloud)
        for broken in ("near name", "name reused"):
            rc, _, out, cloud = run(broken)
            self.assertEqual(rc, 0, out)
            self.assertEqual(list(cloud.box), [THEIRS, NEAR])
            self.assertNotIn(NEAR, cloud.deleted)

    def test_a_lost_create_is_found_by_its_key_or_reported(self):
        rc, _, out, cloud = run("lost create")   # and someone else has a sandbox of that name
        self.assertEqual((rc, list(cloud.box)), (1, [THEIRS, NEAR]), out)
        self.assertNotIn("by hand", out)
        for broken in ("504 on create", "empty id", "their id in a 201"):
            _, _, out, cloud = run(broken)
            self.assertRegex(out, r"a sandbox named gpu-e2e-\w+-1 may be running")
            self.assertEqual(cloud.deleted, [])

    def test_only_the_named_process_is_signalled(self):
        sid = "sbx_" + "A" * 26
        for case in ("the same", "reused", "no socket", "other binary"):
            with self.subTest(case), tempfile.TemporaryDirectory() as d:
                sock, p = f"{d}/{sid}/api.sock", f"{d}/proc/4242"
                os.makedirs(p); os.makedirs(os.path.dirname(sock))

                def write(path, text):
                    with open(path, "w") as f:
                        f.write(text)
                if case != "no socket":
                    write(sock, "")
                write(p + "/cmdline", f"cloud-hypervisor\0--api-socket\0{sock}\0")
                os.symlink("/x/python3" if case == "other binary" else "/x/cloud-hypervisor", p + "/exe")
                write(p + "/status", f"Uid:\t{os.getuid()}\t{os.getuid()}\n")
                stat = lambda start: write(p + "/stat", "4242 (x) " + " ".join(["0"] * 19 + [start]))
                stat("77")
                sent = []

                def opened(pid):   # the process ends and its pid goes to another VM of the name, just now
                    if case == "reused":
                        stat("99")
                    return pid + 1

                def script(*args):
                    out = io.StringIO()
                    with mock.patch.dict(os.environ, PT_PROC=d + "/proc"), mock.patch.object(sys, "argv", ["-c", sid, *args]), \
                            mock.patch.object(os, "pidfd_open", opened, create=True), mock.patch.object(os, "kill", lambda *a: self.fail("os.kill")), \
                            mock.patch.object(e2e.signal, "pidfd_send_signal", lambda *a: sent.append(a), create=True), contextlib.redirect_stdout(out):
                        try:
                            exec(e2e.VMM, {})
                        except SystemExit as e:
                            return out.getvalue() if e.code == 0 else e.code
                    return out.getvalue()
                self.assertEqual([v["pid"] for v in json.loads(script("gone", "0"))], [4242], "it is there, with or without its socket")
                said = script("kill", "4242", "77")
                self.assertEqual(sent, [(4243, e2e.signal.SIGKILL)] if case == "the same" else [], said)

    def test_an_interrupt_cleans_up_and_is_not_a_pass(self):
        for when in (True, "create"):
            rc, _, out, cloud = run(interrupt=when)
            self.assertEqual(rc, 2, out)
            self.assertGreater(len(cloud.deleted), 0)
            self.clean(cloud)

    def test_no_id_reaches_the_host(self):
        r = e2e.Run({"PT_API_URL": "http://x", "PT_API_KEY": "k", "PT_GPU_TPL": "t", "PT_GPU_HOST": "false"}, True)
        r.on_host = lambda *a: self.fail("asked the host")
        for sid in ("", None, "sbx_", ".*", THEIRS):
            with self.assertRaises(e2e.Abort):
                r.vmm(sid, "kill", 2, "1")
            with self.assertRaises(e2e.Abort):
                r.remove(sid)

    def test_the_expected_answer(self):
        def slow(i, seed, rounds):
            x = seed ^ i
            for _ in range(rounds):
                x = (x * 1664525 + 1013904223) & 0xFFFFFFFF
            return x.to_bytes(4, "little")
        self.assertEqual(digest(77, 13, 256), e2e.hashlib.sha256(b"".join(slow(i, 77, 13) for i in range(256))).hexdigest())

    @unittest.skipUnless(sys.platform == "linux" and shutil.which("cc"), "needs Linux and cc")
    def test_the_kill_takes_one_real_process(self):
        with tempfile.TemporaryDirectory() as d:
            exe = d + "/cloud-hypervisor"
            src = ('#include <string.h>\n#include <sys/socket.h>\n#include <sys/un.h>\n#include <unistd.h>\n#include <stdio.h>\n'
                   'int main(int c,char**v){struct sockaddr_un a={AF_UNIX};strcpy(a.sun_path,v[2]);int s=socket(AF_UNIX,SOCK_STREAM,0);'
                   'bind(s,(void*)&a,sizeof a);puts("up");fflush(stdout);sleep(60);}')
            subprocess.run(["cc", "-w", "-x", "c", "-", "-o", exe], input=src.encode(), check=True)
            ids, ps = ["sbx_" + c * 26 for c in "ABC"], []
            for i in ids + [ids[2]]:   # the third id has two
                os.makedirs(f"{d}/vms/{i}", exist_ok=True)
                ps.append(subprocess.Popen([exe, "--api-socket", f"{d}/vms/{i}/api.sock", "--device", "path=/sys/bus/pci/devices/0000:01:00.0"], stdout=subprocess.PIPE))
                ps[-1].stdout.readline()
            r = e2e.Run({"PT_API_URL": "http://x", "PT_API_KEY": "k", "PT_GPU_TPL": "t", "PT_GPU_HOST": "bash -c"}, True)
            r.made = ids + ["sbx_" + "D" * 26]
            try:
                v = r.vmm(ids[0])
                self.assertEqual((v["pid"], v["gpus"]), (ps[0].pid, ["0000:01:00.0"]))
                for bad in ((ids[1], "kill", v["pid"], v["start"]), (ids[0], "kill", v["pid"], "1"), (ids[2],), ("sbx_" + "D" * 26,)):
                    with self.assertRaises(e2e.Bad):
                        r.vmm(*bad)
                self.assertEqual([p.poll() for p in ps], [None] * 4)
                r.vmm(ids[0], "kill", v["pid"], v["start"])
                self.assertEqual((ps[0].wait(5), [p.poll() for p in ps[1:]]), (-9, [None] * 3))
                self.assertEqual(r.vmm(ids[0], "gone", 5), [])
            finally:
                [(p.kill(), p.wait(), p.stdout.close()) for p in ps]


if __name__ == "__main__":
    unittest.main()
