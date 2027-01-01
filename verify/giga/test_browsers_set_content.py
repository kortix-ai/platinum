"""Local tests for checks_browsers_set_content; they do not replace the live check."""
import os
import subprocess
import unittest
from unittest import mock

import checks_browsers_set_content as c
from core import REGISTRY

PROXY = os.path.join(os.path.dirname(__file__), "..", "..", "apps", "api", "src", "browsers", "guest", "cdp-proxy.cjs")
OK = {"load":{"ms": 46, "text": "giga load"}, "domcontentloaded": {"ms": 22, "text": "giga domcontentloaded"}}


class SetContentCheck(unittest.TestCase):
    def test_registered(self):
        self.assertIn("browsers.set_content", REGISTRY)
        self.assertTrue(REGISTRY["browsers.set_content"].serial)
        self.assertEqual(REGISTRY["browsers.set_content"].cost, "heavy")

    def test_both_framings_are_driven(self):
        # 1.65 passes the tag as an argument's value, 1.66 writes it into the code (#5370): one of each.
        self.assertEqual(c.VERSIONS, ("1.65.1", "1.66.1"))
        self.assertLess(c.SET_CONTENT_MAX_MS, c.TIMEOUT_MS)

    def test_the_cdp_url_goes_in_the_env_not_argv(self):
        seen = {}

        def run(args, env=None, **_):
            seen.update(args=args, env=env)
            return subprocess.CompletedProcess(args, 0, stdout='noise\n{"load":{"ms":1}}\n', stderr="")
        with mock.patch.object(c.subprocess, "run", run):
            self.assertEqual(c._drive("node", "/pw", "wss://h.example/devtools/browser/x?token=t"), {"load": {"ms": 1}})
        self.assertFalse(any("token=t" in a for a in seen["args"]))
        self.assertEqual(seen["env"]["GIGA_CDP_URL"], "wss://h.example/devtools/browser/x?token=t")
        self.assertEqual(seen["env"]["GIGA_PW_DIR"], "/pw")

    def test_node_gets_the_system_ca_store(self):
        """A lane's TLS comes from its Caddy local CA in the system store, which node does not read by itself."""
        with mock.patch.object(c.os.path, "isfile", lambda f: f == "/etc/ssl/certs/ca-certificates.crt"), \
                mock.patch.object(c.ssl, "get_default_verify_paths", lambda: mock.Mock(cafile="/usr/lib/ssl/cert.pem")):
            self.assertEqual(c._system_ca_env({}), {"NODE_EXTRA_CA_CERTS": "/etc/ssl/certs/ca-certificates.crt"})
            # SSL_CERT_FILE is the bundle Python verifies with when set, so node gets the same one.
            with mock.patch.object(c.os.path, "isfile", lambda f: True):
                self.assertEqual(c._system_ca_env({"SSL_CERT_FILE": "/x/ca.pem"}), {"NODE_EXTRA_CA_CERTS": "/x/ca.pem"})
        # A runner that already names extra CAs keeps its own; a runner with no bundle passes nothing.
        self.assertEqual(c._system_ca_env({"NODE_EXTRA_CA_CERTS": "/own.pem"}), {})
        with mock.patch.object(c.os.path, "isfile", lambda f: False):
            self.assertEqual(c._system_ca_env({}), {})

    def test_drive_passes_the_ca_store_to_node(self):
        seen = {}

        def run(args, env=None, **_):
            seen.update(env=env)
            return subprocess.CompletedProcess(args, 0, stdout='{"load":{"ms":1}}\n', stderr="")
        with mock.patch.object(c, "_system_ca_env", lambda: {"NODE_EXTRA_CA_CERTS": "/sys.pem"}), \
                mock.patch.object(c.subprocess, "run", run):
            c._drive("node", "/pw", "wss://h.example/x")
        self.assertEqual(seen["env"]["NODE_EXTRA_CA_CERTS"], "/sys.pem")

    def test_the_marker_is_the_proxys_own(self):
        """The grep names the value regex of this proxy's source, which the minifier keeps as written."""
        with open(PROXY) as f:
            src = f.read()
        marker = c._READS_PARSED.split("-e '")[1].split("'")[0]
        self.assertIn(f"const SET_CONTENT_VALUE = {marker}", src)

    def _run_create_current(self, procs, templates):
        """_create_current against a scripted target: each create's proxy is current or not (procs), and
        the template list moves through `templates`. Returns (result or the Fail, deleted browser ids)."""
        made, deleted, states = iter(procs), [], iter(templates)
        last = {}

        class Ctx:
            def exec(self, sid, cmd):
                return ("1\n" if sid.endswith("new") else "0\n"), 0, 1

            def req(self, method, path, **_):
                deleted.append(path.rsplit("/", 1)[1])
                return 200, {}, 1

            def note(self, _):
                pass

        def create(ctx, extra):
            i = next(made)
            return {"id": f"brw_{i}", "sandbox_id": f"sbx_{i}"}

        def template_states(ctx):
            last["s"] = next(states, last.get("s"))
            return last["s"]
        with mock.patch.object(c, "_create", create), mock.patch.object(c, "_template_states", template_states), \
                mock.patch.object(c.time, "sleep", lambda s: None):
            try:
                return c._create_current(Ctx()), deleted
            except c.Fail as e:
                return e, deleted

    def test_a_current_browser_is_used_at_once(self):
        got, deleted = self._run_create_current(["1new"], [{"t-a": "ready"}])
        self.assertEqual(got["id"], "brw_1new")
        self.assertEqual(deleted, [])

    def test_an_old_templates_browser_waits_for_the_new_one(self):
        # Before: one ready template; the first create starts the new one's build; then it is ready.
        got, deleted = self._run_create_current(
            ["1old", "2new"], [{"t-a": "ready"}, {"t-a": "ready", "t-b": "building"}, {"t-a": "ready", "t-b": "building"},
                               {"t-a": "ready", "t-b": "ready"}])
        self.assertEqual(got["id"], "brw_2new")
        self.assertEqual(deleted, ["brw_1old"])

    def test_old_on_the_newest_template_too_fails(self):
        got, deleted = self._run_create_current(["1old", "2old"], [{"t-a": "ready"}, {"t-a": "ready", "t-b": "ready"}])
        self.assertIsInstance(got, c.Fail)
        self.assertIn("on the newest template too", str(got))
        self.assertEqual(deleted, ["brw_1old", "brw_2old"])

    def test_verdict(self):
        self.assertIsNone(c.verdict("1.66.1", OK))
        # What #5370 looked like: the wait never ends before the client's own timeout.
        hung = {**OK, "load": {"ms": 15003, "error": "page.setContent: Timeout 15000ms exceeded."}}
        self.assertIn("waitUntil=load failed after 15003 ms", c.verdict("1.66.1", hung))
        slow = {**OK, "domcontentloaded": {"ms": c.SET_CONTENT_MAX_MS + 1, "text": "giga domcontentloaded"}}
        self.assertIn("want at most", c.verdict("1.65.1", slow))
        self.assertIn("left 'x' in the page", c.verdict("1.65.1", {**OK, "load": {"ms": 5, "text": "x"}}))
        self.assertIn("no result for setContent waitUntil=domcontentloaded", c.verdict("1.65.1", {"load": OK["load"]}))
        self.assertIn("connectOverCDP: refused", c.verdict("1.66.1", {"error": "connectOverCDP: refused"}))
        self.assertIn("no result", c.verdict("1.66.1", None))


if __name__ == "__main__":
    unittest.main()
