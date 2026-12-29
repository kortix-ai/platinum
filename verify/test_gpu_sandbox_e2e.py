"""gpu_sandbox_e2e.py against a stubbed control plane, host and guest: a good one passes, and every
broken one is reported as broken. python3 -m unittest verify/test_gpu_sandbox_e2e.py"""
import contextlib, io, json, os, re, shutil, signal, subprocess, sys, tempfile, threading, time, unittest, warnings
from unittest import mock
import urllib.response
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import gpu_sandbox_e2e as e2e



class Clock:
    """Waiting takes no time: every wait of the script only moves this on."""
    now = 1.8e9 + 0.75

    def time(self):
        return self.now

    def sleep(self, s):
        self.now += s


clock = e2e.time = Clock()
digest = e2e.lcg_digest
e2e.lcg_digest = lambda seed, rounds: digest(seed, rounds, 16)   # the full size takes a second
CARDS = ["GPU-00000000-0000-0000-0000-00000000000%d" % i for i in (1, 2)]

BDFS, MODEL, ALL = ["0000:01:00.0", "0000:02:00.0"], "10de:2c3a", {"scrub", "limit", "price", "torch"}
# what goes wrong → price_usd_hour, its _min and its _max. A sandbox really pays 1.5, or nothing.
FREE = "unpriced", "unpriced without gpu_hours", "varies, and this one is free", "varies, and only the organization pays"
PRICES = {"unpriced": (0, 0, 0), "unpriced costs": (0, 0, 0), "unpriced without gpu_hours": (0, 0, 0), "price is text": ("1.50", "1.50", "1.50"),
          "price varies": (None, 1.25, 2), "varies from nothing": (None, 0, 2), "varies, and this one is free": (None, 0, 2), "varies, and only the organization pays": (None, 0, 2),
          "varies, and this one costs more": (None, 0.5, 1.25), "varies, and this one costs less": (None, 1.75, 3), "varies, and is free all the same": (None, 0.5, 2),
          "varies, and the organization pays another": (None, 0.5, 2), "price null, and yet one": (None, 1.5, 1.5), "price of a range": (1.5, 1.5, 2), "price beside its range": (1.5, 2, 2),
          "varies from next to nothing, and is free": (None, 0.00002, 2), "varies from nothing, to less": (None, 0, 2),
          "range upside down": (None, 2, 1), "price below nothing": (None, -1, 2)}
THEIRS, NEAR = "sbx_SOMEONEELSES0000000000", "sbx_THEIRSTOONEARNAME00000"


class Cloud:
    """Two GPUs, a control plane, a host and its guests. `broken` names what goes wrong."""
    def __init__(self, broken="", without=()):
        self.has, self.cap, self.ended = ALL - set(without), 8 if broken in ("other 503", "their id in a 503") else 2, 0   # ended: GPU-seconds of deleted sandboxes
        self.journal, self.drilled, self.job, self.looked, self.before = [], set(), None, 0, None
        self.broken, self.box, self.n, self.deleted, self.killed, self.agent = broken, {}, 0, [], [], 100
        self.nonce, self.usage_seen, self.bad_cost = "", False, None
        self.created, self.wrong = [], []   # the ids of this run's own creates; what the script must not do. Raised, it would only be one more lost answer to it
        self.keys, self.vms, self.leaked, self.theirs = {}, {}, {}, [THEIRS]   # leaked: card → whose stop or death kept it
        self.box[THEIRS] = {"id": THEIRS, "name": "theirs", "state": "running", "cards": [], "pid": 7}

    def free(self):
        used = [c for b in self.box.values() if b["state"] == "running" for c in b["cards"]]
        return [c for c in CARDS if c not in used and c not in self.leaked and c not in self.drilled]

    def over(self, gpus):
        return "limit" in self.has and 2 - len(self.drilled) - self.idle() + gpus > self.cap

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
            of = CARDS[0] if self.broken == "receipt of another card" else c
            done = {"scrub failed": f"memory scrub: exit status 1 ({of})", "receipt in words of its own": json.dumps({"ok": True, "uuid": of, "coverage_pct": 99})}.get(
                self.broken, f"memory cleared: { {'scrub half': '16000 of 32000', 'one MiB of one': '1 of 1', 'more than the card': '64000 of 64000'}.get(self.broken, '31900 of 32000') } MiB written and read back in 900 ms ({of})")
            at = {"receipt too old": self.looked - 0.5, "receipt too late": clock.now + 9999}.get(self.broken, clock.now)
            if self.broken != "no receipt" and "scrub" in self.has:
                self.journal.append((at, f"{at:.6f} gpu-1 platinum-host-agent[99]: 2026/12/27 10:00:00 [gpu] {BDFS[CARDS.index(c)]} {done}"))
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
            self.created += made
            return answer
        return self.answer(method, path, body)

    def answer(self, method, path, body):
        path, br = path.split("?")[0], self.broken
        if path == "/v1/gpu/capacity":
            up = 2 if br == "drill still counted" else 2 - len(self.drilled)
            price, low, high = PRICES.get(br, (1.5, 1.5, 1.5))
            models = [{"type": "h100" if br == "no price for the model" else "rtx-pro-4500", "price_usd_hour": price, "price_usd_hour_min": low, "price_usd_hour_max": high}]
            models = {"models null": None, "models by name": {"rtx-pro-4500": 1.5}, "models without a price": [{"type": "rtx-pro-4500"}], "price without its range": [{"type": "rtx-pro-4500", "price_usd_hour": None}]}.get(br, models)
            return 200, {"gpuTotal": up, "gpuFree": self.idle(), **({"models": models} if "price" in self.has else {})}
        if path == "/v1/auth/orgs/quota":
            used = 0 if br == "limit counts nothing" and self.usage_seen else 2 - len(self.drilled) - self.idle()
            used = min(used, 1) if br == "limit counts one" and self.usage_seen else used
            gpus = {"gpus": {"used": used} if br == "limit without a cap" else {"used": used, "cap": self.cap}}
            pool = {**{k: {"used": 1, "cap": None if k == "ramMb" else 9} for k in ("cpu", "ramMb", "diskGb")}, **(gpus if "limit" in self.has else {})}
            pool = {"empty pool": {}, "pool of nulls": {"cpu": None, "ramMb": None, "diskGb": None}, "pool without a disk": {k: pool[k] for k in ("cpu", "ramMb")}}.get(br, pool)
            return 200, {"pool": pool}
        if path == "/v1/auth/me":
            return 200, {"orgId": "org1"}
        if path == "/v1/templates":
            rows = [{"name": "cuda", "state": "ready"}]
            if "torch" in self.has:
                rows.append({"name": "cuda-pytorch" if br == "template by plain name" else "cuda-pytorch-2.1-ab", "state": "building" if br == "template not ready" else "ready"})
            if br == "template without a state":
                del rows[1]["state"]
            return 200, {"templates in a page": {"rows": rows}, "templates under list": {"list": []}, "templates as text": "none"}.get(br, rows)
        if path == "/v1/billing/usage":
            self.usage_seen = True   # the limit step is the next one
            units = self.ended + sum(b["gpus"] * (clock.now - b["born"]) for b in self.box.values() if "born" in b)
            if br == "org charged only before":   # what the sandboxes of the earlier steps used, and nothing since
                self.before = units = self.before or units
            if br == "org is late":   # written once a minute
                units -= units % 60
            if br == "org charged twice":
                units *= 2
            e = {"units": units, "micros": round(units / 3600 * 1.5e6 / (2 if br in ("org at half the price", "varies, and the organization pays another") else 1)), "rows": 1}
            return 200, {} if br == "org has no by_event" else {"by_event": {} if br == "org is not charged" or br in FREE[:3] else {"sandbox.uptime/gpu": e}}
        if path == "/internal/admin/hosts.json":
            gpus = [{"bdf": b, "model": MODEL, **({"state": "quarantined", "why": "reset: no" if br == "drill for another reason" else "memory scrub: exit status 1"}
                     if self.drilled and (CARDS[i] in self.drilled or br == "drill marks both") and br != "drill not quarantined" else {"state": "free"})} for i, b in enumerate(BDFS)]
            rows = [{"id": "h0", "state": "ready", "metadata": {}}, {"id": "h1", "state": "ready", "metadata": {"gpus": gpus}}]
            return 200, {"list": rows} if br == "hosts under list" else rows
        if path == "/v1/sandboxes" and method == "GET":
            return 200, {"data": []} if br == "sandboxes in an object" else list(self.box.values())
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
            if br == "hosts before the limit" and self.usage_seen and self.idle() < body["gpus"]:
                return 503, {"code": "capacity", "resource": "gpu"}
            if self.over(body["gpus"]) and not (br == "limit not on create" and self.usage_seen):
                return 429, {"code": "pool_exceeded", "resource": "cpu" if br == "limit names cpu" else "gpus"}
            if self.idle() < body["gpus"]:
                return 503, ({"code": "shutting_down"} if br == "other 503" else {"code": "capacity", "resource": "gpu", "id": THEIRS} if br == "their id in a 503" else {"code": "capacity", "resource": "gpu"})
            b = {"id": f"sbx_{self.n:022d}", "name": body["name"], "gpus": body["gpus"], "gone": 0, "gpuType": None if br == "type dropped" else kind, "born": clock.now, "template": body["template"]}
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
            self.ended += b["gpus"] * (clock.now - b["born"])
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
            if br in ("gpu is free", "varies, and is free all the same", "varies from next to nothing, and is free", *FREE):
                cost["gpu"] = 0
            if br == "charged, no price published":
                cost["gpu"] = .02
            if br == "varies from nothing, to less":
                cost["gpu"] = -1e-6
            if br == "another part below nothing":
                cost["cpu"] = -.01
            if br == "charged twice":
                cost["gpu"] *= 2
            hours = {"gpu_hours": 0 if br == "no gpu_hours" else round(secs / 3600, 4)} if "price" in self.has and not br.endswith("without gpu_hours") else {}
            if self.bad_cost:   # besides what `broken` says of the price
                cost["cpu"], total = self.bad_cost
                return 200, {"gpu_seconds": secs, **hours, "cost_breakdown_usd": cost, "cost_usd": sum(cost.values()) if total is None else total}
            if br in ("empty breakdown", "no costs at all"):
                return 200, {"gpu_seconds": secs, **hours, **({"cost_breakdown_usd": {}, "cost_usd": 0} if br == "empty breakdown" else {})}
            return 200, {"gpu_seconds": secs, **hours, "cost_breakdown_usd": {"no breakdown": None, "no gpu cost": {"cpu": .01}}.get(br, cost), "cost_usd": .01 if br == "gpu not in the total" else sum(cost.values())}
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
            if br == "hosts before the limit on start" and self.idle() < b["gpus"]:
                return 503, {"code": "capacity", "resource": "gpu"}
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
        if cmd == e2e.READY and br == ("pytorch says nothing" if b["template"].startswith("cuda-pytorch") else "old template"):
            return ok("")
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

    def shell(self, cmd):
        if cmd.startswith("journalctl"):
            assert " -o short-unix " in cmd
            since = int(re.search(r"--since @(\d+)$", cmd)[1])
            return "\n".join(["-- Boot 1 --", f"{clock.now:.6f} gpu-1 platinum-host-agent[99]: [gpu] other line {{"] + [l for t, l in self.journal if t >= since])
        if "id -u" in cmd:
            return "0 active"
        if "restart" in cmd:
            self.agent += 1
        return str(self.agent) if "MainPID" in cmd else "active"

    def python(self, script, *args):
        if script == e2e.SCRUB:
            self.looked = clock.now
            return json.dumps({"now": clock.now, "command": "/x/scrub" if self.broken == "own scrub" else "", "builtin": "scrub" in self.has})
        if script == e2e.DRILL:
            assert args[1].startswith("gpu-e2e-")
            if self.broken == "drill refused":
                if args[0] == "break":
                    raise e2e.Bad("on the host, exit 1: an earlier drill was not undone")
                return ""
            self.agent += 1
            if args[0] == "break":
                self.drilled = set(CARDS) if self.broken == "drill takes both" else {CARDS[BDFS.index(args[2])]}
            elif self.broken != "drill not undone":
                self.drilled = set()
            return ""
        sid, op = args[0], args[1]
        assert script == e2e.VMM
        if sid not in self.created:
            self.wrong.append(f"{op} on the host: {sid} is not of this run")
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


def run(broken="", strict=True, host=True, interrupt=False, without=(), drill=True, **env):
    cloud = Cloud(broken, without)

    def urlopen(req, timeout):
        """The control plane without a socket: a run makes thousands of requests, and each would leave a closed connection behind."""
        path, auth = req.full_url.removeprefix("http://cp"), req.get_header("Authorization")
        own = re.fullmatch(r"/v1/sandboxes/([^/?]+)(/[a-z]+)?", path)
        if req.method != "GET" and (req.method, path) != ("POST", "/v1/sandboxes") and not (req.method in ("POST", "DELETE") and own and own[1] in cloud.created):
            cloud.wrong.append(f"{req.method} {path}: the script changes nothing but its own sandboxes")
        if auth != "Bearer " + (r.admin if path.startswith("/internal/") else r.key):
            cloud.wrong.append(f"{req.method} {path}: the wrong token")
        if broken == "echo of " + req.method + " " + path:   # a proxy's debug page; `pad` puts the 300th character inside the token
            pad = 300 - len("{'org': 'SOMEONE ELSE', 'error': '', 'authorization': 'Bearer ") - 20
            raise e2e.urllib.error.HTTPError(req.full_url, 500, "", {}, io.BytesIO(json.dumps({"org": "SOMEONE ELSE", "error": "e" * pad, "authorization": auth}).encode()))
        with lock:
            code, b = cloud.api(req.method, path, json.loads(req.data or b"{}"), req.get_header("Idempotency-key"))
            raw = io.BytesIO(b"<html>gateway timeout</html>" if b is None else json.dumps(b).encode())
        if code >= 400:
            raise e2e.urllib.error.HTTPError(req.full_url, code, "", {}, raw)
        return e2e.urllib.response.addinfourl(raw, {}, req.full_url, code)
    lock = threading.Lock()
    r = e2e.Run({"PT_API_URL": "http://cp", "PT_API_KEY": "k", "PT_GPU_TPL": "cuda", "PT_GPU_HOST": "x" if host else "", "PT_ADMIN_TOKEN": "admin", **env}, strict, drill)
    r.on_host, r.on_host_py = cloud.shell, cloud.python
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
        r.unsupported = r.interrupted
    out, keep = io.StringIO(), {s: e2e.signal.getsignal(s) for s in (e2e.signal.SIGINT, e2e.signal.SIGTERM, e2e.signal.SIGHUP)}
    with contextlib.redirect_stdout(out), mock.patch.object(e2e.urllib.request, "urlopen", urlopen):
        rc = r.main()
    [e2e.signal.signal(s, h) for s, h in keep.items()]
    if cloud.wrong:
        raise AssertionError(cloud.wrong)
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
        self.assertEqual(r.undo, {})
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
            **{b: "a receipt for each of the 2 GPUs" for b in ("no receipt", "receipt too old", "receipt too late", "receipt of another card", "receipt in words of its own", "one card not scrubbed", "scrub failed")},
            **{b: "at least 90% of the memory nvidia-smi shows" for b in ("scrub half", "one MiB of one", "more than the card")},
            "sandboxes in an object": "could not look for copies",
            **{b: "/v1/templates is not a JSON array" for b in ("templates in a page", "templates under list", "templates as text", "template without a state")}, "pytorch says nothing": "/dev/pt-gpu: not within",
            "models null": "models is None", "models by name": "models is {", "models without a price": "is 'missing', from",
            "unpriced without gpu_hours": "gpu_hours is", "priced without gpu_hours": "gpu_hours is",
            "org charged only before": "grew by [0.0, 0, ", "org charged twice": "as the sandbox's did", "org at half the price": "by what they cost", "org has no by_event": "no by_event",
            "template not ready": "is not ready: ['building']", "torch sees nothing": "is_available()", "torch sees one": "device_count() is 2",
            "torch stays on the cpu": "multiplied on every one", "torch is wrong": "to the bit", "torch crashes": "no kernel image",
            "no price for the model": "not one price", "price is text": "is '1.50'", "price without its range": "from 'missing' to 'missing'",
            **{b: "the price of rtx-pro-4500 is" for b in ("price null, and yet one", "price of a range", "price beside its range", "range upside down", "price below nothing")},
            **{b: "GPU-seconds at $" for b in ("varies, and this one costs more", "varies, and this one costs less", "varies, and is free all the same", "varies from next to nothing, and is free", "varies from nothing, to less", "no breakdown", "no gpu cost")},
            "varies, and the organization pays another": "by what they cost at $0.5 to $2/h", "varies, and only the organization pays": "not charged for it either", "unpriced costs": "costs nothing", "gpu is free": "GPU-seconds at $1.5/h",
            "charged twice": "GPU-seconds at $1.5/h", "gpu not in the total": "sum of its parts", "another part below nothing": "sum of its parts", "no gpu_hours": "gpu_hours is", "org is not charged": "grew by [0, 0, ",
            "limit counts nothing": "counts the one GPU", "limit not on create": "one over the limit", "limit not on start": "a start over the limit",
            "refused start runs": "is still stopped", "limit names cpu": "over the organization's limit of 2", "hosts before the limit": "one over the limit", "hosts before the limit on start": "a start over the limit", "limit counts one": "at its limit of 2", "residue": "memory scrub does not work", "lost create": "HTTP 504",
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
        for broken, word in (("limit without a cap", "pool.gpus is {'used': 0}"), ("empty pool", "pool.cpu is None"), ("pool of nulls", "pool.cpu is None"), ("pool without a disk", "pool.diskGb is None")):
            rc, _, out, cloud = run(broken)
            self.assertEqual((rc, cloud.deleted), (2, []), out)
            self.assertIn(word, out)

    def with_a_limit(self, cap, **k):
        cloud = Cloud(); cloud.cap = cap
        with mock.patch(__name__ + ".Cloud", lambda *a: cloud):
            return (*run(**k)[:3], cloud)

    def test_the_limit_is_tested_as_far_as_the_operator_set_it(self):
        rc, r, out, _ = run()   # as many as the host has: both, with one sandbox running and with all GPUs taken
        self.assertEqual(rc, 0, out)
        for word in ("✓.*a create of 2 GPU\\(s\\), one over the limit → 429", "✓.*at its limit of 2", "✓.*a start over the limit → 429", "✓.*is still stopped", "✓.*with room under the limit it starts"):
            self.assertRegex(out, word)
        for cap, creates in ((3, 3), (8, 8), (9, None)):   # out of the host's reach: no start; and past what one create may ask for: no create
            for strict in (True, False):
                with self.subTest(cap, strict=strict):
                    rc, r, out, cloud = self.with_a_limit(cap, strict=strict)
                    self.assertEqual((rc, r.n["FAIL"], r.n["SKIPPED"]), (int(strict), 0, 1 if creates else 2), out)
                    self.assertIn(f"a start over the organization's GPU limit: the 2 GPU(s) here cannot reach its {cap}. Set maxTotalGpus to 2", out)
                    self.assertEqual(f"a create of {creates} GPU(s), one over the limit" in out, bool(creates), out)
                    self.assertEqual(f"a create over the organization's GPU limit of {cap}: one create takes at most 8" in out, not creates, out)
                    self.assertIn("RESULT: NOT PASSED\n" if strict else "RESULT: PASSED, without what is SKIPPED above\n", out)
                    self.clean(cloud)
        rc, _, out, cloud = self.with_a_limit(1)
        self.assertEqual((rc, cloud.deleted), (2, []), out)
        self.assertIn("set its maxTotalGpus to 2", out)

    def test_the_stub_sees_what_is_not_the_scripts_to_change(self):
        for ask in (("POST", f"/v1/sandboxes/{THEIRS}/exec", {"cmd": ["true"]}), ("POST", f"/v1/sandboxes/{THEIRS}/stop", {}), ("DELETE", f"/v1/sandboxes/{THEIRS}"),
                    ("POST", "/v1/sandboxes/sbx_unknown/start", {}), ("POST", "/v1/volumes", {}), ("PATCH", "/internal/admin/org-overrides/org1", {}), ("PATCH", "a's own")):
            with self.subTest(ask[:2]), self.assertRaisesRegex(AssertionError, "changes nothing but its own"), \
                    mock.patch.object(e2e.Run, "unsupported", lambda r: r.api(ask[0], ask[1].replace("a's own", f"/v1/sandboxes/{r.a}"), *ask[2:])):
                run()
        with self.assertRaisesRegex(AssertionError, "is not of this run"), mock.patch.object(e2e.Run, "unsupported", lambda r: r.on_host_py(e2e.VMM, THEIRS, "gone", 1)):
            run()

    def test_no_line_of_a_create_can_lose_its_sandbox(self):
        """An interrupt before each line that runs once the sandbox with every GPU of the limit step is there."""
        code, at, lines = {e2e.Run.send.__code__, e2e.Run.ask.__code__}, 0, []
        while len(lines) == at:
            cloud, at = Cloud(), at + 1

            def trace(frame, event, arg):
                if frame.f_code not in code or len(lines) == at:
                    return None
                if event == "line" and cloud.usage_seen and any(b.get("gpus") == 2 for b in cloud.box.values()):
                    lines.append(frame.f_lineno) if len(seen) == at - 1 else None
                    seen.append(1)
                    if len(lines) == at:
                        raise KeyboardInterrupt
                return trace
            seen, was = [], sys.gettrace()
            with mock.patch(__name__ + ".Cloud", lambda *a: cloud):
                sys.settrace(trace)
                try:
                    rc, r, out, _ = run(drill=False)
                finally:
                    sys.settrace(was)
            with self.subTest(at, lines=lines[-1:]):
                self.assertEqual(rc, 2 if len(lines) == at else 0, out)
                self.clean(cloud)
                self.assertEqual(sorted(cloud.deleted), sorted(cloud.created))
                self.assertEqual(len(cloud.created), sum(sid is not None for _, sid in cloud.keys.values()), "a create sent again made another")
                self.assertEqual((r.made, r.lost, "by hand" in out), ([], {}, False), out)
        self.assertGreater(len(lines), 9)

    def signalled(self, at=None, then=None):
        """One run with real signals: the first at the `at`th line of the way through main(), or else at the refused start
        of the limit step; the second `then` lines after it. (exit code, how many were sent, its output)"""
        cloud, sent, lines = Cloud(), [], []
        way = {f.__code__ for f in (e2e.Run.main, e2e.Run.steps, e2e.Run.interrupted, e2e.Run.deaf, e2e.Run.cleanup)}

        def fire():
            sent.append(1)
            del lines[:]
            os.kill(os.getpid(), signal.SIGINT)

        def call(r, method, path, *a, real=e2e.Run.call, **k):
            v = real(r, method, path, *a, **k)
            if at is None and v[0] == 429 and path.endswith("/start"):
                self.assertEqual(sorted((b["state"], len(b["cards"])) for b in cloud.box.values() if "gpus" in b), [("running", 2), ("stopped", 1)])
                fire()
            return v

        def trace(frame, event, arg):
            if frame.f_code not in way:
                return None
            if event == "line" and signal.getsignal(signal.SIGINT) is not signal.default_int_handler:
                lines.append(1)
                if len(lines) == (then if sent else at) and len(sent) < 2:
                    fire()
            return trace
        keep, was = {s: signal.getsignal(s) for s in e2e.SIGNALS}, sys.gettrace()
        with mock.patch(__name__ + ".Cloud", lambda *a: cloud), mock.patch.object(e2e.Run, "call", call):
            signal.signal(signal.SIGINT, signal.default_int_handler)
            sys.settrace(trace)
            try:
                rc, _, out, _ = run(drill=False)
            except KeyboardInterrupt:
                rc, out = "it ended without its cleanup", ""
            finally:
                sys.settrace(was)
                [signal.signal(s, h) for s, h in keep.items()]
        self.assertIn(rc, (0, 2))
        self.clean(cloud)
        self.assertEqual("STOPPED EARLY: interrupted" in out, rc == 2, out)
        return rc, len(sent), out

    def test_a_second_signal_does_not_end_the_cleanup(self):
        n, sent = 0, 2
        while sent == 2:   # at each line from the first signal to the end of the cleanup
            n += 1
            with self.subTest(n):
                sent = 0
                rc, sent, out = self.signalled(then=n)
                self.assertEqual(rc, 2, out)
        self.assertGreater(n, 20)

    def test_a_signal_between_two_steps_cleans_up(self):
        n, rc = 0, 2
        while rc == 2:   # until one comes after the last step
            n += 1
            with self.subTest(n):
                rc = None
                rc, _, _ = self.signalled(at=n)
        self.assertGreater(n, 20)

    def test_the_result_names_the_drill_that_was_not_run(self):
        self.assertTrue(run()[2].endswith("RESULT: PASSED\n"))
        for env in ({}, {"PT_ADMIN_TOKEN": ""}):   # the token is the drill's alone
            rc, r, out, _ = run(drill=False, **env)
            self.assertEqual((rc, r.n["SKIPPED"]), (0, 0), out)
            self.assertTrue(out.endswith("RESULT: PASSED, without the quarantine drill\n"), out)
        self.assertTrue(run(drill=False, without=["torch"])[2].endswith("RESULT: PASSED, without PyTorch (NOT HERE above), without the quarantine drill\n"))
        self.assertTrue(run("no usage", drill=False)[2].endswith("RESULT: NOT PASSED\n"))

    def test_no_token_is_ever_printed(self):
        key, admin = "pt_live_SENTINELKEY0123456789abcdef", "SENTINELADMIN0123456789abcdef"
        for call in ("GET /internal/admin/hosts.json",
                     "POST /v1/sandboxes", "GET /v1/auth/orgs/quota", "GET /v1/templates"):
            with self.subTest(call):
                rc, _, out, _ = run("echo of " + call, drill=True, PT_API_KEY=key, PT_ADMIN_TOKEN=admin)
                self.assertNotEqual(rc, 0, out)
                self.assertIn("HTTP 500", out)
                self.assertNotRegex(out, "SENTINEL" + ("|SOMEONE ELSE" if "/internal/" in call else ""))
        r = e2e.Run({"PT_API_URL": "http://127.0.0.1:1", "PT_API_KEY": key + "\n", "PT_GPU_TPL": "t"}, True)   # http.client quotes a header it refuses
        self.assertNotIn("SENTINEL", str(r.api("GET", "/v1/gpu/capacity")))

    def test_an_array_is_not_an_object_without_fields(self):
        r = e2e.Run({"PT_API_URL": "http://cp", "PT_API_KEY": "k", "PT_GPU_TPL": "t"}, True)
        for body in ([], [{"models": []}], None, "x"):
            raw = json.dumps(body).encode()
            with mock.patch.object(e2e.urllib.request, "urlopen", lambda *a, **k: e2e.urllib.response.addinfourl(io.BytesIO(raw), {}, "", 200)):
                with self.assertRaisesRegex(e2e.Bad, "not a JSON object"):
                    r.good("GET", "/v1/gpu/capacity")
                self.assertEqual(r.call("GET", "/v1/gpu/capacity"), (200, body))

    def test_what_does_not_exist_is_named_and_fails_nothing(self):
        for without, broken, word in ((["scrub"], "", "the memory scrub between tenants"), (["limit"], "", "the organization's GPU limit"), (["price"], "", "GPU pricing"),
                                      (["torch"], "", "PyTorch"), ([], "unpriced", "GPU pricing")):
            with self.subTest(word, broken=broken):
                rc, r, out, _ = run(broken, without=without)
                self.assertEqual((rc, r.n["FAIL"], r.n["SKIPPED"], r.n["NOT HERE"]), (0, 0, 0, 1), out)
                self.assertRegex(out, r"RESULT: PASSED, without " + re.escape(word) + r" \(")
        rc, r, out, _ = run("charged, no price published", without=["price"])
        self.assertEqual((rc, r.n["FAIL"]), (1, 1), out)
        self.assertRegex(out, r"✗.*price is not published")
        rc, r, out, _ = run(without=ALL)
        self.assertEqual((rc, r.n["NOT HERE"]), (0, 4), out)
        rc, _, out, _ = run(without=["torch"], PT_GPU_PYTORCH_TPL="mine")   # one that was asked for by name must be there
        self.assertEqual(rc, 1, out)
        self.assertIn("template mine is not ready: there is none", out)

    def test_a_price_may_vary_by_the_board(self):
        for broken in ("price varies", "varies from nothing"):
            rc, r, out, _ = run(broken)
            self.assertEqual((rc, r.n["NOT HERE"], r.n["SKIPPED"]), (0, 0, 0), out)
            self.assertRegex(out, r"✓.*GPU-seconds at \$[\d.]+ to \$2/h")
            self.assertRegex(out, r"✓.*by what they cost at \$[\d.]+ to \$2/h")
        for strict in (True, False):   # free, or not charged by mistake: that is not proven, and pricing is not absent
            rc, r, out, _ = run("varies, and this one is free", strict=strict)
            self.assertEqual((rc, r.n["FAIL"], r.n["NOT HERE"], r.n["SKIPPED"]), (int(strict), 0, 0, 1), out)
            self.assertIn("this type costs $0 to $2/h", out)

    def test_the_other_costs_count_without_a_gpu_price_too(self):
        for broken, without in (("", ["price"]), ("unpriced", []), ("varies, and this one is free", []), ("", [])):
            for bad in ((-.01, None), (-.01, .01), (.01, -.01), ("0.01", .01), (None, 0), (.01, 5), (.01, "0.01")):   # cpu, total (None: the sum)
                with self.subTest(broken, without=without, bad=bad):
                    cloud = Cloud(broken, without); cloud.bad_cost = bad
                    with mock.patch(__name__ + ".Cloud", lambda *a: cloud):
                        rc, r, out, _ = run(broken, without=without, strict=False)
                    self.assertEqual((rc, "STOPPED EARLY" in out), (1, False), out)
                    self.assertRegex(out, r"✗.*the sum of its parts, the GPU's too, and none is below 0")

    def test_a_usage_without_costs_is_no_pass_without_a_gpu_price_either(self):
        for broken in ("empty breakdown", "no costs at all"):
            rc, _, out, _ = run(broken, without=["price"])
            self.assertEqual((rc, "STOPPED EARLY" in out), (1, False), out)

    def test_a_usage_without_a_gpu_cost_does_not_end_the_run(self):
        for broken in ("no breakdown", "no gpu cost"):
            rc, _, out, _ = run(broken)
            self.assertEqual((rc, "STOPPED EARLY" in out), (1, False), out)

    def test_what_exists_and_was_not_tested_fails_a_strict_run(self):
        for broken, env, word in (("mixed host", {}, "this host mixes 10de:2330 10de:2c3a"),
                                  ("own scrub", {}, "PT_GPU_SCRUB_CMD=/x/scrub runs in place")):
            for strict in (True, False):
                rc, r, out, _ = run(broken, strict=strict, without=["price"], **env)
                self.assertEqual((rc, r.n["FAIL"], r.n["SKIPPED"]), (int(strict), 0, 1), out)
                self.assertIn(word, out)

    def test_only_the_pytorch_step_needs_the_guests_own_word(self):
        rc, _, out, _ = run("old template")
        self.assertEqual(rc, 0, out)
        self.assertIn("built by an older host", out)

    def test_the_organizations_usage_may_be_a_minute_behind(self):
        rc, _, out, _ = run("org is late")
        self.assertEqual(rc, 0, out)

    def test_the_pytorch_template_is_found_with_or_without_its_version(self):
        for broken in ("", "template by plain name"):
            rc, _, out, _ = run(broken)
            self.assertEqual(rc, 0, out)
            self.assertRegex(out, r"✓.*to the bit")

    def test_usage_needs_no_host(self):
        rc, r, out, cloud = run(host=False, strict=False, drill=False)
        self.assertEqual((rc, r.n["FAIL"]), (0, 0), out)
        self.assertRegex(out, r"✓.* GPU-seconds \(")
        self.assertRegex(out, r"✓.* a start over the limit")
        self.clean(cloud)
        rc, _, out, _ = run("no usage", host=False, strict=False, drill=False)
        self.assertEqual(rc, 1, out)

    def test_the_quarantine_drill(self):
        rc, r, out, cloud = run(drill=True)
        self.assertEqual((rc, r.n["FAIL"], cloud.drilled), (0, 0, set()), out)
        self.assertIn("counts 1 of 2 GPUs", out)
        for broken, word in {"drill not quarantined": "quarantined: not within", "drill takes both": "one GPU short: not within", "drill card handed out": "a sandbox gets another card", "drill marks both": "no other card is quarantined", "drill still counted": "one GPU short: not within",
                             "drill for another reason": "the reason is its scrub", "drill not undone": "GPUs free: not within",
                             "drill refused": "an earlier drill was not undone", "hosts under list": "hosts.json is not a JSON array"}.items():
            with self.subTest(broken):
                rc, r, out, cloud = run(broken, drill=True)
                self.assertEqual(rc, 1, out)
                self.assertRegex(out, r"✗.*" + re.escape(word))
                self.assertEqual(cloud.drilled == set(), broken != "drill not undone")
                self.clean(cloud)
        self.assertEqual(run(drill=True, PT_ADMIN_TOKEN="")[0], 2)
        self.assertEqual(run(drill=True, host=False, strict=False)[0], 2)

    @contextlib.contextmanager
    def a_host(self, d, real="", exe=b""):
        """The script's own way to a host, with `bash -c`: files under d, and a systemctl that writes down its calls."""
        for at in ("/bin", "/proc/4242", "/usr/local/sbin"):
            os.makedirs(d + at)
        for path, text in {"/bin/systemctl": f'#!/bin/sh\necho "$*" >> {d}/calls\n[ "$1" = show ] && echo 4242\nexit 0\n', "/calls": "", "/proc/4242/exe": "ELF " + exe.decode(),
                           "/proc/4242/environ": "A=b\0" + (f"PT_GPU_SCRUB_CMD={real}\0" if real else "")}.items():
            with open(d + path, "w") as f:
                f.write(text)
        os.chmod(d + "/bin/systemctl", 0o755)
        with mock.patch.dict(os.environ, PT_ROOT=d, PATH=d + "/bin:" + os.environ["PATH"]):
            yield e2e.Run({"PT_API_URL": "http://x", "PT_API_KEY": "k", "PT_GPU_TPL": "t", "PT_GPU_HOST": "bash -c"}, True)

    def test_what_clears_a_card_is_read_through_a_shell(self):
        for real, exe in (("", b"pt-gpu-scrub-vm"), ("", b"an older agent"), ("/x/my scrub", b"pt-gpu-scrub-vm")):
            with self.subTest(real, exe=exe), tempfile.TemporaryDirectory() as d, self.a_host(d, real, exe) as r:
                seen = r.on_host_json(e2e.SCRUB)
                self.assertGreater(seen.pop("now"), 1.7e9)
                self.assertEqual(seen, {"command": real, "builtin": b"scrub" in exe})
                self.assertEqual(r.on_host("echo $((1 + 1))"), "2")

    def test_the_drill_fails_one_card_and_leaves_nothing(self):
        for own in (True, False):
            with self.subTest(own), tempfile.TemporaryDirectory() as d, self.a_host(d, d + "/my scrub" if own else "") as r:
                with open(d + "/my scrub", "w") as f:
                    f.write("#!/bin/sh\necho real $1\n")
                os.chmod(d + "/my scrub", 0o755)
                before = {os.path.join(at, f) for at, _, fs in os.walk(d) for f in fs}
                r.on_host_py(e2e.DRILL, "break", "run-1", BDFS[0])
                drill = d + "/usr/local/sbin/pt-gpu-scrub-drill"
                got = [subprocess.run([drill, b], capture_output=True, text=True) for b in BDFS]
                self.assertEqual([(g.returncode, g.stdout) for g in got], [(1, "quarantine drill\n"), (0, f"real {BDFS[1]}\n" if own else "")])
                with open(d + "/run/pt-gpu-drill.env") as f:
                    self.assertEqual(f.read(), "# run-1\nPT_GPU_SCRUB_CMD=/usr/local/sbin/pt-gpu-scrub-drill\n")
                with open(d + "/run/systemd/system/platinum-host-agent.service.d/zz-gpu-drill.conf") as f:
                    self.assertEqual(f.read(), "# run-1\n[Service]\nEnvironmentFile=/run/pt-gpu-drill.env\n")
                during = {os.path.join(at, f) for at, _, fs in os.walk(d) for f in fs}
                self.assertEqual(len(during - before), 3)
                with self.assertRaisesRegex(e2e.Bad, "an earlier drill was not undone"):
                    r.on_host_py(e2e.DRILL, "break", "run-2", BDFS[1])
                r.on_host_py(e2e.DRILL, "mend", "run-2")
                self.assertEqual({os.path.join(at, f) for at, _, fs in os.walk(d) for f in fs}, during, "another run's drill")
                for _ in range(2):   # the second has nothing left to do
                    r.on_host_py(e2e.DRILL, "mend", "run-1")
                with open(d + "/calls") as f:
                    self.assertEqual([l for l in f.read().splitlines() if not l.startswith("show")], ["daemon-reload", "restart platinum-host-agent"] * 2)
                self.assertEqual({os.path.join(at, f) for at, _, fs in os.walk(d) for f in fs}, before)

    def test_the_drill_takes_no_file_that_is_not_its_own(self):
        paths = ("/usr/local/sbin/pt-gpu-scrub-drill", "/run/pt-gpu-drill.env", "/run/systemd/system/platinum-host-agent.service.d/zz-gpu-drill.conf")
        for path in paths:
            for link in (False, True):   # a link to nowhere is there too
                with self.subTest(path, link=link), tempfile.TemporaryDirectory() as d, self.a_host(d) as r:
                    os.makedirs(os.path.dirname(d + path), exist_ok=True)
                    if link:
                        os.symlink("/nowhere", d + path)
                    else:
                        with open(d + path, "w") as f:
                            f.write("someone's\n")
                    before = {os.path.join(at, f) for at, _, fs in os.walk(d) for f in fs}
                    with self.assertRaisesRegex(e2e.Bad, "an earlier drill.*" + re.escape(path)):
                        r.on_host_py(e2e.DRILL, "break", "run-1", BDFS[0])
                    r.on_host_py(e2e.DRILL, "mend", "run-1")
                    self.assertEqual({os.path.join(at, f) for at, _, fs in os.walk(d) for f in fs}, before)
                    with open(d + "/calls") as f:
                        self.assertNotIn("restart", f.read())
        with tempfile.TemporaryDirectory() as d, self.a_host(d) as r:   # its restart fails: what is left is still its own, and the next try ends it
            r.on_host_py(e2e.DRILL, "break", "run-1", BDFS[0])
            with open(d + "/bin/systemctl") as f:
                good = f.read()
            with open(d + "/bin/systemctl", "w") as f:
                f.write("#!/bin/sh\nexit 1\n")
            with self.assertRaises(e2e.Bad):
                r.on_host_py(e2e.DRILL, "mend", "run-1")
            self.assertTrue(os.path.exists(d + paths[0]))
            with open(d + "/bin/systemctl", "w") as f:
                f.write(good)
            r.on_host_py(e2e.DRILL, "mend", "run-1")
            self.assertEqual([p for p in paths if os.path.exists(d + p)], [])
            with open(d + "/calls") as f:
                self.assertEqual(f.read().count("restart"), 2)

    def test_receipts(self):
        text = "[gpu] 0000:01:00.0 memory cleared: 9 of 10 MiB written and read back in 7 ms (" + CARDS[0] + ")"
        line = "1.500000 h platinum-host-agent[9]: "
        self.assertEqual(e2e.receipts(f"{line}2026/12/27 10:00:00 {text}", 1, 2), {BDFS[0]: (9, 10, CARDS[0])})
        for more in (f"{text} nonce=1f", f"{text}, nonce 1f", text[:-1] + ", nonce 1f)", text[:-1] + " nonce=1f) image=2"):
            self.assertEqual(e2e.receipts(line + more, 1, 2), {BDFS[0]: (9, 10, CARDS[0])}, more)
        for bad in (f"{line}a guest said: {text}", f"{line}{text}x", f"{line}{text[:-1]}0)", line + text[:-1], f"{line}{text.replace('in 7 ms ', '')} nonce=1f", f"{line}{text.replace(CARDS[0], 'nonce=1f')}", text, f"{line}{text.replace('cleared', 'kept')}", f"0.900000{line[8:]}{text}", f"2.100000{line[8:]}{text}"):
            self.assertEqual(e2e.receipts(bad, 1, 2), {}, bad)

    def test_the_names_come_from_the_control_plane(self):
        with warnings.catch_warnings(record=True) as seen:
            warnings.simplefilter("always")
            self.assertEqual(e2e.gpu_names()[MODEL], "rtx-pro-4500")
        self.assertEqual([str(w.message) for w in seen], [], "the file is closed")
        with mock.patch.object(e2e, "MODELS", "/nowhere"), self.assertRaises(e2e.Bad):
            e2e.gpu_names()

    def test_memory_that_was_not_covered_is_inconclusive(self):
        for broken in ("bad write", "low coverage"):
            rc, r, out, _ = run(broken)
            self.assertEqual((rc, r.n["FAIL"]), (1, 0), out)
            self.assertGreater(r.n["INCONCLUSIVE"], 0)
            self.assertNotIn("✓\033[0m tenant B", out)

    def test_a_skip_is_a_failure_only_when_strict(self):
        self.assertEqual(run(host=False, strict=False, drill=False)[0], 0)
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
