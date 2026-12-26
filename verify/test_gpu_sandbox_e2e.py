"""gpu_sandbox_e2e.py against a stubbed control plane, host and guest: a good one passes, and every
broken one is reported as broken. python3 -m unittest verify/test_gpu_sandbox_e2e.py"""
import contextlib, io, json, os, re, shutil, subprocess, sys, tempfile, threading, unittest
from unittest import mock
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import gpu_sandbox_e2e as e2e

e2e.POLL, e2e.SETTLE, e2e.USAGE_WINDOW = 0.01, 0, 0.4
digest = e2e.lcg_digest
e2e.lcg_digest = lambda seed, rounds: digest(seed, rounds, 16)   # the full size takes a second
CARDS = ["GPU-00000000-0000-0000-0000-00000000000%d" % i for i in (1, 2)]

THEIRS, NEAR = "sbx_SOMEONEELSES0000000000", "sbx_THEIRSTOONEARNAME00000"


class Cloud:
    """Two GPUs, a control plane, a host and its guests. `broken` names what goes wrong."""
    def __init__(self, broken=""):
        self.broken, self.box, self.n, self.deleted, self.killed, self.agent = broken, {}, 0, [], [], 100
        self.keys, self.vms, self.leaked, self.theirs = {}, {}, {}, [THEIRS]   # leaked: card → whose stop or death kept it
        self.box[THEIRS] = {"id": THEIRS, "name": "theirs", "state": "running", "cards": [], "pid": 7}

    def free(self):
        used = [c for b in self.box.values() if b["state"] == "running" for c in b["cards"]]
        return [c for c in CARDS if c not in used and c not in self.leaked]

    def idle(self):
        return 2 - sum(len(b["cards"]) for b in self.box.values() if b["state"] == "running")

    def boot(self, b, gpus):
        self.leaked = {c: o for c, o in self.leaked.items() if o != b["id"]}   # as the host agent: a claim first releases its owner's
        cards = CARDS[:gpus] if self.broken == "same card" or (self.broken == "same card after restart" and self.agent > 100 and not self.killed) else self.free()[:gpus]
        b.update(cards=cards, state="running" if len(cards) == gpus else "failed-start", pid=1000 + self.n)
        self.n += 1
        self.vms[b["id"]] = b["pid"]

    def lost(self, b):   # what a VM that is gone leaves behind
        self.vms.pop(b["id"], None)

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
            return 200, {"gpuTotal": 2, "gpuFree": self.idle()}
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
            if self.idle() < body["gpus"]:
                return 503, ({"code": "shutting_down"} if br == "other 503" else {"code": "capacity", "resource": "gpu", "id": THEIRS} if br == "their id in a 503" else {"code": "capacity", "resource": "gpu"})
            b = {"id": f"sbx_{self.n:022d}", "name": body["name"], "gpus": body["gpus"], "gone": 0}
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
            return 200, {"gpu_seconds": 5 if br == "no usage" else 5 + self.tick()}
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
            self.boot(b, b["gpus"]); return 202, {}
        if op == "exec":
            return self.exec(b, body["cmd"])
        if op == "clone" and br in ("clone works", "clone's answer is lost"):
            c = {"id": f"sbx_{self.n:022d}", "name": "copy", "gpus": 1, "metadata": {"clonedFrom": sid}}
            self.boot(c, 1); self.box[c["id"]] = c; self.theirs.append(c["id"])   # not provably ours: left, and reported
            return (201, {"id": c["id"], "cloned_from": sid}) if br == "clone works" else (504, None)
        return 409, {"code": "gpu_unsupported"}

    def tick(self):
        import time
        return time.time() % 1e6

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
        if cmd[0] == "nvidia-smi":
            return ok("" if br == "empty nvidia-smi" else "".join(f"{c}, NVIDIA X, 32000, 595.1\n" for c in b["cards"]))
        if not isinstance(cmd, list) or cmd[0] != "python3":
            return ok("")
        code, args = cmd[2], cmd[3:]
        if code == e2e.SEE:
            return ok("" if br == "no device" else " ".join(["10de:2c3a"] * len(b["cards"])) + "\n")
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
        if not args:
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


def run(broken="", strict=True, host=True, interrupt=False):
    cloud = Cloud(broken)

    class H(BaseHTTPRequestHandler):
        def do(self):
            n = int(self.headers.get("Content-Length") or 0)
            code, b = cloud.api(self.command, self.path, json.loads(self.rfile.read(n) or b"{}"), self.headers.get("Idempotency-Key"))
            raw = b"<html>gateway timeout</html>" if b is None else json.dumps(b).encode()
            self.send_response(code); self.send_header("Content-Length", str(len(raw))); self.end_headers(); self.wfile.write(raw)
        do_GET = do_POST = do_DELETE = do
        log_message = lambda *a: None
    srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    r = e2e.Run({"PT_API_URL": f"http://127.0.0.1:{srv.server_port}", "PT_API_KEY": "k", "PT_GPU_TPL": "cuda", "PT_GPU_HOST": "x" if host else ""}, strict)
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
    wait, r.wait_free = r.wait_free, lambda free, seconds=1: wait(free, 1)
    poll, r.poll = r.poll, lambda what, seconds, fn: poll(what, min(seconds, 1), fn)
    out, keep = io.StringIO(), {s: e2e.signal.getsignal(s) for s in (e2e.signal.SIGINT, e2e.signal.SIGTERM, e2e.signal.SIGHUP)}
    with contextlib.redirect_stdout(out):
        rc = r.main()
    [e2e.signal.signal(s, h) for s, h in keep.items()]
    srv.shutdown(); srv.server_close()
    return rc, r, out.getvalue(), cloud


class Script(unittest.TestCase):
    def clean(self, cloud):
        self.assertEqual(list(cloud.box), cloud.theirs, "only its own sandboxes, and all of them, are deleted")

    def test_a_good_host_passes(self):
        rc, r, out, cloud = run()
        self.assertEqual((rc, r.n["FAIL"], r.n["SKIPPED"], r.n["INCONCLUSIVE"]), (0, 0, 0, 0), out)
        self.assertGreater(r.n["PASS"], 60)
        self.assertEqual(len(cloud.killed), 1)
        self.clean(cloud)

    def test_what_is_broken_is_never_a_pass(self):
        for broken, word in {
            "504 on create": "HTTP 504", "empty id": "id ''", "failed start": "failed-start", "504 on exec": "HTTP 504",
            "no exit code": "no exit code", "exec error": "no exit code", "driver not ready": "nvidia-uvm did not load",
            "no device": "exactly 1 GPU", "empty nvidia-smi": "nvidia-smi answered ''", "no cuda device": "same 1 GPU",
            "wrong answer": "at the same time: right answers", "wrong answer on one": "right answer in", "same card": "another card",
            "other host": "0 hypervisors", "other 503": "resource gpu", "disk lost": "disk is intact", "start fails": "/start → HTTP 503",
            "no usage": "GPU-seconds", "residue": "memory scrub does not work", "lost create": "HTTP 504",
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
