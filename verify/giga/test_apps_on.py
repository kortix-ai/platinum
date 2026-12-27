"""Apps is on for the checks that need it and as it was after them, however they end (checks_apps.py, apps_switch.py,
giga.with_apps_on), against a stand-in for the control plane. No target."""
import json
import os
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import checks_apps
import core
import giga
from test_serial_pool import fake, reach

giga.load_checks()
FLAG = "flags.apps_enabled"


class Plane:
    """What the switches of a control plane do: Apps answers an organization that has the grant while the flag is on."""

    def __init__(self, flag=False, grant=None, says=None, open_to_all=False, refuses=None):
        self.flag, self.grant, self.open_to_all, self.refuses = flag, grant, open_to_all, refuses
        self.says = says or []          # what it answers first when it is asked about the flag: a copy that is behind
        self.log, self.apps = [], {}
        plane = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do(self):
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"null")
                code, out = plane.answer(self.command, self.path, body, self.headers["Authorization"] == "Bearer op")
                out = json.dumps(out).encode()
                self.send_response(code)
                self.send_header("Content-Length", str(len(out)))
                self.end_headers()
                self.wfile.write(out)
            do_GET = do_PUT = do_PATCH = do_POST = do_DELETE = do

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    @property
    def on(self):
        return self.flag and (self.open_to_all or bool(self.grant))

    def answer(self, method, path, body, operator):
        if path.startswith("/internal/admin/"):
            if not operator:
                return 401, {}
            if self.refuses and self.refuses(method, body, self):
                return 500, {"error": "giga"}
            if method == "GET":
                return 200, {"config": [{"key": FLAG, "value": self.says.pop(0) if self.says else self.flag}]}
            if method == "PUT":
                self.log.append(f"flag {body['value']}")
                old, self.flag = self.flag, body["value"]
                return 200, {"old": old}
            old, self.grant = {"apps": self.grant} if self.grant is not None else None, (body.get("set") or {}).get("apps")
            self.log.append(f"grant {self.grant}")
            return 200, {"old": old}
        if path == "/v1/auth/me":
            return 200, {"orgId": "org1"}
        if not self.on:
            return 404, {}
        if method == "POST":
            self.apps[body["slug"]] = "made"
            return 201, {"id": body["slug"]}
        if method == "DELETE":
            self.apps[path.rsplit("/", 1)[1]] = "deleted"
        return 200, []


ONCE = ["grant None", "flag True", "grant 20", "grant None", "flag False"]


class AppsOn(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.dir = Path(d.name)
        for f in ("key", "op"):
            (self.dir / f).write_text(f)
        for p in (patch.object(checks_apps, "OFF_S", 0), patch.object(checks_apps, "ON_S", 0),
                  patch.dict(os.environ, GIGA_TARGETS=str(self.dir / "targets.json"))):
            p.start()
            self.addCleanup(p.stop)

    def plane(self, operator=True, **how):
        p = Plane(**how)
        self.addCleanup(p.server.server_close)
        self.addCleanup(p.server.shutdown)
        meta = {"admin_key_file": str(self.dir / "op")} if operator else {}
        (self.dir / "targets.json").write_text(json.dumps({"t": {"api": f"http://127.0.0.1:{p.server.server_port}", "key_file": str(self.dir / "key"), "meta": meta}}))
        self.target = core.Target.load("t")
        return p

    def run_all(self, *bodies):
        """These bodies as Apps checks of one run, each in apps_on: [(status, detail)]."""
        checks = []
        for i, body in enumerate(bodies):
            c = fake(f"apps.{i}", "checks_apps")
            c.fn = lambda ctx, body=body: self.in_apps(ctx, body)
            c.fn.__module__ = "checks_apps"
            checks.append(c)
        return [(r["status"], r["detail"]) for r in giga.with_apps_on(checks, self.target, "r-abcdef")]

    def in_apps(self, ctx, body):
        with checks_apps.apps_on(ctx) as apps:
            return body(apps)

    def test_one_check_alone_proves_it_off_turns_it_on_and_puts_it_back(self):
        p = self.plane()
        with checks_apps.apps_on(core.Ctx(self.target, "r-abcdef")) as apps:
            self.assertTrue(p.on)
            apps.create({})
        self.assertEqual((p.log, set(p.apps.values())), (ONCE, {"deleted"}))

    def test_many_switch_it_once_and_each_deletes_its_own_apps(self):
        p, seen = self.plane(), []

        def body(apps):
            seen.append(sorted(p.apps.values()))
            apps.create({})
            apps.create({})
        self.assertEqual(self.run_all(body, body, body), [("pass", "")] * 3)
        self.assertEqual((p.log, seen), (ONCE, [[], ["deleted"] * 2, ["deleted"] * 4]))
        self.assertEqual(len(p.apps), 6)  # six names, though all were made within a second

    def test_a_check_that_dies_leaves_it_on_for_the_next_and_the_run_puts_it_back(self):
        p, ran = self.plane(), []

        def fails(apps):
            raise core.Fail("wrong")
        got = self.run_all(fails, lambda apps: 1 / 0, lambda apps: ran.append(p.on), fails)
        self.assertEqual(([s for s, _ in got], ran, p.log), (["fail", "error", "pass", "fail"], [True], ONCE))

    def test_it_goes_back_to_what_it_was(self):
        for flag, grant in ((True, None), (True, 5), (False, 3)):
            with self.subTest(flag=flag, grant=grant):
                p = self.plane(flag=flag, grant=grant)
                self.assertEqual(self.run_all(lambda apps: None), [("pass", "")])
                self.assertEqual((p.flag, p.grant), (flag, grant))

    def test_a_copy_that_still_says_on_is_not_believed(self):
        # The run before put the flag back a moment ago, and the node that is asked has not read that yet.
        p = self.plane(says=[True])
        self.run_all(lambda apps: None)
        self.assertEqual(p.flag, False)

    def test_every_check_fails_where_the_flag_alone_is_enough(self):
        p, ran = self.plane(open_to_all=True), []
        got = self.run_all(ran.append, ran.append, ran.append)
        self.assertEqual((ran, p.flag, p.grant), ([], False, None))
        for status, detail in got:
            self.assertEqual(status, "fail")
            self.assertIn("this org was not granted Apps, yet", detail)

    def test_a_check_finds_it_switched_off_by_somebody_else_and_switches_it_on(self):
        p = self.plane()

        def other(apps):
            p.flag = False
        self.assertEqual(self.run_all(other, lambda apps: self.assertTrue(p.on)), [("pass", "")] * 2)
        self.assertEqual((p.log.count("flag True"), p.flag, p.grant), (2, False, None))

    def test_without_an_operator_credential_every_check_skips_and_nothing_is_switched(self):
        p = self.plane(operator=False)
        self.assertEqual({s for s, _ in self.run_all(self.fail, self.fail)}, {"skip"})
        self.assertEqual(p.log, [])

    def test_a_switch_that_is_refused_fails_the_check_and_leaves_things_as_they_were(self):
        p = self.plane(grant=3, refuses=lambda method, body, plane: method == "PUT" and body["value"])
        (status, detail), = self.run_all(self.fail)
        self.assertEqual((status, p.flag, p.grant), ("fail", False, 3))
        self.assertIn("PUT /internal/admin/config/flags.apps_enabled True -> 500", detail)

    def test_the_last_check_fails_if_it_cannot_be_put_back(self):
        p = self.plane(refuses=lambda method, body, plane: method == "PUT" and not body["value"])
        real = subprocess.Popen
        impatient = lambda cmd, **kw: real([cmd[0], "-c", "import sys, apps_switch as s; s.BACK_S = 0; sys.argv = sys.argv[1:]\ntry: s.main(*sys.argv)\nexcept s.core.Fail: sys.exit(1)", *cmd[2:]],
                                           cwd=HERE, **kw)
        with patch.object(checks_apps.subprocess, "Popen", impatient):
            got = self.run_all(lambda apps: None, lambda apps: None)
        self.assertEqual([s for s, _ in got], ["pass", "fail"])
        self.assertIn("Apps is not as it was before this run: PUT", got[1][1])
        self.assertTrue(p.flag)

    def test_a_run_that_is_killed_leaves_it_as_it_was(self):
        for how, group in ((signal.SIGKILL, False), (signal.SIGTERM, False), (signal.SIGKILL, True), (signal.SIGTERM, True)):
            with self.subTest(how=how.name, group=group):
                p = self.plane(grant=7)
                run = subprocess.Popen([sys.executable, "-c", "import time, core, checks_apps as c\nc.OFF_S = c.ON_S = 0\n"
                                        "with c.kept_on(), c.apps_on(core.Ctx(core.Target.load('t'), 'r-abcdef')):\n    print('in', flush=True); time.sleep(60)"],
                                       cwd=HERE, stdout=subprocess.PIPE, text=True, start_new_session=True)
                self.assertEqual(run.stdout.readline(), "in\n")
                self.assertEqual((p.flag, p.grant), (True, 20))
                (os.killpg if group else os.kill)(run.pid, how)
                run.communicate()
                end = time.monotonic() + 10
                while (p.flag, p.grant) != (False, 7) and time.monotonic() < end:
                    time.sleep(0.05)
                self.assertEqual((p.flag, p.grant), (False, 7))


class Order(unittest.TestCase):
    def test_apps_is_on_only_while_checks_run_that_switch_it_on(self):
        src = {c.id: reach(c.fn) for c in core.REGISTRY.values()}
        serial = [c for c in core.REGISTRY.values() if c.serial]
        uses = {i for i, s in src.items() if "def apps_on(" in s}
        self.assertGreater(len(uses), 70)
        self.assertEqual({c.id for c in giga.serial_plan(serial, 3)[3] if giga.needs_apps(c)}, uses)  # none is in a pool or a chain
        # The others that ask for Apps run while it is off, and pass or skip then.
        self.assertEqual({i for i, s in src.items() if "/v1/apps" in s} - uses, {"apps.experimental_visibility", "apps.idle_guest_continuity"})

    def test_the_others_run_first(self):
        ran = []
        made = [fake("apps.a", "checks_apps"), fake("x.b", "m"), fake("apps.idle", "checks_apps_idle"), fake("apps.c", "checks_apps"), fake("x.d", "m")]

        def check(c, *a):
            ran.append((c.id, checks_apps._kept is not None))
            return {"check": c.id, "status": "pass", "detail": ""}
        with patch.object(giga.core, "run_check", check):
            out = [r["check"] for r in giga.correctness([], made, None, "r", 1, 1)]
        self.assertEqual(ran, [("x.b", False), ("apps.idle", False), ("x.d", False), ("apps.a", True), ("apps.c", True)])
        self.assertEqual(out, [c for c, _ in ran])


if __name__ == "__main__":
    unittest.main()
