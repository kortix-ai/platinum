"""Offline oracle tests for browsers.extensions, not live platform evidence.

A fake target answers the way a control plane with the extension store does (uploads checked, a
restricted browser refusing a cookies extension, the content script's mark in the page, nothing in a
browser without extensions), and the ways one without it, or with a broken load, does."""
import contextlib
import json
import unittest

import checks_browser_extensions as c
from core import Fail, REGISTRY

CHROME_ID = "a" * 32


class Target:
    def __init__(self, store=True, mark=True, leaks=False):
        self.store, self.mark, self.leaks = store, mark, leaks
        self.notes, self.metrics, self.n = [], {}, 0

    def reserve(self, n=1):
        pass

    def adopt(self, sid):
        pass

    def time(self, name, ms):
        pass

    def note(self, msg):
        self.notes.append(msg)

    def metric(self, name, value):
        self.metrics[name] = value

    def req(self, method, path, body=None, data=None, headers=None, **_):
        if path.startswith("/v1/browsers/extensions"):
            if not self.store:
                return 404, {"error": "no such route", "code": "not_found"}, 1
            if method == "DELETE":
                return 200, {"deleted": True}, 1
            if method == "GET":
                return 200, {"id": path.rsplit("/", 1)[1], "chrome_id": CHROME_ID}, 1
            if len(data) > 10 * 1024 * 1024:
                return 413, {"code": "payload_too_large"}, 1
            import io
            import zipfile
            m = json.loads(zipfile.ZipFile(io.BytesIO(data)).read("manifest.json"))
            if m["manifest_version"] != 3:
                return 400, {"code": "extension_invalid"}, 1
            if "debugger" in m.get("permissions", []):
                return 400, {"code": "extension_permission_refused"}, 1
            self.n += 1
            blockers = [f"the {x} permission ..." for x in m.get("permissions", []) if x in ("cookies", "declarativeNetRequest", "scripting")]
            blockers += [f"content_scripts[{i}] runs in an isolated world ..." for i, cs in enumerate(m.get("content_scripts", [])) if cs.get("world") != "MAIN"]
            return 201, {"id": f"bex_{self.n}", "name": "giga-probe", "version": "1.0.0", "chrome_id": CHROME_ID, "restricted_blockers": blockers}, 1
        if method == "DELETE":
            return 200, {}, 1
        if body.get("cdp_access") == "restricted":
            return 400, {"code": "extension_not_allowed"}, 1
        b = {"id": "brw_x", "sandbox_id": f"sbx_{body.get('name')}", "status": "running"}
        if body.get("extensions"):
            b["extensions"] = [{"id": body["extensions"][0], "name": "giga-probe", "version": "1.0.0", "chrome_id": CHROME_ID}]
        return 201, b, 1

    def exec(self, sid, cmd, timeout_ms=0, check_rc=True):
        if "pt-ext-probe.js" in cmd:
            return json.dumps({"mark": CHROME_ID if self.mark else None, "runtime": "undefined"}), "", 0
        if "test -e" in cmd:
            return ("dir policy" if self.leaks else ""), "", 0
        if "cmdline" in cmd:
            return "/usr/bin/chromium --headless=new", "", 0
        return "123", "", 0


class Extensions(unittest.TestCase):
    def setUp(self):
        self._on = c.browsers_on
        c.browsers_on = lambda ctx: contextlib.nullcontext()

    def tearDown(self):
        c.browsers_on = self._on

    def test_registered_as_a_heavy_serial_correctness_check(self):
        chk = REGISTRY["browsers.extensions"]
        self.assertEqual((chk.category, chk.kind, chk.cost, chk.serial), ("browsers", "correctness", "heavy", True))

    def test_passes_with_the_store(self):
        t = Target()
        c.browsers_extensions(t)
        self.assertEqual(t.metrics["extension_page"]["mark"], CHROME_ID)

    def test_fails_without_the_store(self):
        with self.assertRaisesRegex(Fail, "upload of a manifest_version 3 zip -> 404"):
            c.browsers_extensions(Target(store=False))

    def test_fails_when_the_content_script_does_not_run(self):
        with self.assertRaisesRegex(Fail, "did not mark"):
            c.browsers_extensions(Target(mark=False))

    def test_fails_when_an_isolated_content_script_is_no_blocker(self):
        t = Target()
        real = t.req

        def lax(method, path, body=None, data=None, headers=None, **kw):
            code, b, ms = real(method, path, body=body, data=data, headers=headers, **kw)
            if isinstance(b, dict) and "restricted_blockers" in b:
                b["restricted_blockers"] = [x for x in b["restricted_blockers"] if not x.startswith("content_scripts")]
            return code, b, ms
        t.req = lax
        with self.assertRaisesRegex(Fail, "the stored extension reads"):
            c.browsers_extensions(t)

    def test_fails_when_a_plain_browser_has_extension_files(self):
        with self.assertRaisesRegex(Fail, "without extensions has"):
            c.browsers_extensions(Target(leaks=True))


if __name__ == "__main__":
    unittest.main()
