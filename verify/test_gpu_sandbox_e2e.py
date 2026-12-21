"""gpu_sandbox_e2e.py against a stubbed control plane, host and guest: a good one passes, and every
broken one is reported as broken. python3 -m unittest verify/test_gpu_sandbox_e2e.py"""
import contextlib, io, json, os, re, shutil, subprocess, sys, tempfile, threading, unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import gpu_sandbox_e2e as e2e

e2e.POLL, e2e.SETTLE, e2e.USAGE_WINDOW = 0.01, 0, 0.4
digest = e2e.lcg_digest
e2e.lcg_digest = lambda seed, rounds: digest(seed, rounds, 16)   # the full size takes a second
CARDS = ["GPU-00000000-0000-0000-0000-00000000000%d" % i for i in (1, 2)]


class Cloud:
    """Two GPUs, a control plane, a host and its guests. `broken` names what goes wrong."""
    def __init__(self, broken=""):
        self.broken, self.box, self.n, self.deleted, self.killed, self.agent = broken, {}, 0, [], [], 100
        self.box["sbx_SOMEONEELSES0000000000"] = {"id": "sbx_SOMEONEELSES0000000000", "name": "theirs", "state": "running", "cards": [], "pid": 7}

    def free(self):
        used = [c for b in self.box.values() if b["state"] == "running" for c in b["cards"]]
        return [c for c in CARDS if c not in used]

    def idle(self):
        return 2 - sum(len(b["cards"]) for b in self.box.values() if b["state"] == "running")

    def boot(self, b, gpus):
        b.update(cards=CARDS[:gpus] if self.broken == "same card" else self.free()[:gpus], state="running", pid=1000 + self.n)
        self.n += 1

    def api(self, method, path, body):
        path, br = path.split("?")[0], self.broken
        if path == "/v1/gpu/capacity":
            return 200, {"gpuTotal": 2, "gpuFree": self.idle()}
        if path == "/v1/sandboxes" and method == "GET":
            return 200, list(self.box.values())
        if path == "/v1/sandboxes":
            if br == "504 on create":
                return 504, None
            if br == "lost create" and self.n:
                self.box[f"sbx_{self.n:022d}"] = {"id": f"sbx_{self.n:022d}", "name": body["name"], "state": "running", "cards": [], "pid": 5}
                return 504, None
            if self.idle() < body["gpus"]:
                return 503, ({"code": "shutting_down"} if br == "other 503" else {"code": "capacity", "resource": "gpu"})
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
            return 200, {}
        if op == "":
            return 200, b
        if op == "usage":
            self.n += 1
            return 200, {"gpu_seconds": 5 if br == "no usage" else 5 + self.tick()}
        if op == "stop" and not body:
            b["state"] = "stopped"; return 202, {}
        if op == "start":
            if br == "start fails":
                return 503, {"code": "capacity"}
            self.boot(b, b["gpus"]); return 202, {}
        if op == "exec":
            return self.exec(b, body["cmd"])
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
        assert script == e2e.VMM and e2e.SANDBOX_ID.match(sid)
        b = self.box[sid]
        if op == "gone":
            return "[]"
        if op == "kill":
            self.killed.append(sid); b.update(state="failed-start")
        elif self.broken == "other host":
            raise e2e.Bad(f"on the host, exit 1: 0 hypervisors for {sid}, want exactly 1")
        return json.dumps({"pid": b["pid"], "start": "1", "gpus": [f"0000:0{CARDS.index(c) + 1}:00.0" for c in b["cards"]]})


def run(broken="", strict=True, host=True, interrupt=False):
    cloud = Cloud(broken)

    class H(BaseHTTPRequestHandler):
        def do(self):
            n = int(self.headers.get("Content-Length") or 0)
            code, b = cloud.api(self.command, self.path, json.loads(self.rfile.read(n) or b"{}"))
            raw = b"<html>gateway timeout</html>" if b is None else json.dumps(b).encode()
            self.send_response(code); self.send_header("Content-Length", str(len(raw))); self.end_headers(); self.wfile.write(raw)
        do_GET = do_POST = do_DELETE = do
        log_message = lambda *a: None
    srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    r = e2e.Run({"PT_API_URL": f"http://127.0.0.1:{srv.server_port}", "PT_API_KEY": "k", "PT_GPU_TPL": "cuda", "PT_GPU_HOST": "x" if host else ""}, strict)
    r.on_host = cloud.host
    if interrupt:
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
        self.assertEqual(list(cloud.box), ["sbx_SOMEONEELSES0000000000"], "only its own sandboxes, and all of them, are deleted")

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
            "no usage": "GPU-seconds", "residue": "PT_GPU_SCRUB_CMD", "lost create": "HTTP 504",
        }.items():
            with self.subTest(broken):
                rc, r, out, cloud = run(broken)
                self.assertNotEqual(rc, 0, out)
                self.assertGreater(r.n["FAIL"], 0, out)
                self.assertRegex(out, r"✗.*" + re.escape(word))
                self.assertNotIn("RESULT: PASSED", out)
                self.clean(cloud)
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

    def test_an_interrupt_cleans_up_and_is_not_a_pass(self):
        rc, _, out, cloud = run(interrupt=True)
        self.assertEqual(rc, 2, out)
        self.clean(cloud)

    def test_no_id_reaches_the_host(self):
        r = e2e.Run({"PT_API_URL": "http://x", "PT_API_KEY": "k", "PT_GPU_TPL": "t", "PT_GPU_HOST": "false"}, True)
        r.on_host = lambda *a: self.fail("asked the host")
        for sid in ("", None, "sbx_", ".*", "sbx_" + "A" * 25 + "/"):
            with self.assertRaises(e2e.Abort):
                r.vmm(sid, "kill", 2, "1")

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
            try:
                v = r.vmm(ids[0])
                self.assertEqual((v["pid"], v["gpus"]), (ps[0].pid, ["0000:01:00.0"]))
                for bad in ((ids[1], "kill", v["pid"], v["start"]), (ids[0], "kill", v["pid"], "1"), (ids[2],), ("sbx_" + "D" * 26,)):
                    with self.assertRaises(e2e.Bad):
                        r.vmm(*bad)
                self.assertEqual([p.poll() for p in ps], [None] * 4)
                r.vmm(ids[0], "kill", v["pid"], v["start"])
                self.assertEqual((ps[0].wait(5), [p.poll() for p in ps[1:]]), (-9, [None] * 3))
                self.assertEqual(r.vmm(ids[0], "gone"), [])
            finally:
                [(p.kill(), p.wait(), p.stdout.close()) for p in ps]


if __name__ == "__main__":
    unittest.main()
