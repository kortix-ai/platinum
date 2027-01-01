"""Local tests for checks_compat_browsers; they do not replace the live check."""
import os
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch

import checks_compat_browsers as c
from core import REGISTRY, Fail, Skip

FLOW_OUT = """CREATED brw_A
TIME bb_create_ms 812
PASS  bb.sessions.create  — brw_A in 812 ms
PROFILE bpf_P
FAIL  bb context carried the cookie into the next session
PASS  steel.sessions.release
TIME bad not-a-number
done: 1 failed
"""


def fake_ctx(on: dict, admin=True, probes=None):
    """A target whose compat flags start as `on`; PUTs flip them, as the admin config route does."""
    probes = c.PROBES if probes is None else probes
    state = dict(on)
    puts = []

    def req(method, path, body=None, **kw):
        if method == "PUT":
            flag = path.rsplit("/", 1)[1]
            puts.append((flag, body["value"]))
            old, state[flag] = state.get(flag, False), body["value"]
            return 200, {"ok": True, "old": old}, 1
        for flag, probe in probes.items():
            if path == probe:
                return (200, [], 1) if state.get(flag) else (404, {"code": "not_found"}, 1)
        raise AssertionError(path)
    ctx = Mock()
    ctx.req.side_effect = req
    ctx.t.key = "pt_live_k"
    ctx.t.meta = {"admin_key_file": "/nonexistent"} if admin else {}
    return ctx, puts, state


class ParseFlow(unittest.TestCase):
    def test_rows_ids_and_times(self):
        r = c.parse_flow(FLOW_OUT)
        self.assertEqual(r["created"], ["brw_A"])
        self.assertEqual(r["profiles"], ["bpf_P"])
        self.assertEqual(r["times"], {"bb_create_ms": 812})
        self.assertEqual(len(r["passed"]), 2)
        self.assertEqual(r["failed"], ["bb context carried the cookie into the next session"])


class CompatOn(unittest.TestCase):
    def test_already_on_changes_nothing(self):
        ctx, puts, _ = fake_ctx({f: True for f in c.FLAGS})
        with c.compat_on(ctx):
            pass
        self.assertEqual(puts, [])

    def test_off_is_switched_on_then_back_off(self):
        ctx, puts, state = fake_ctx({"flags.compat_browserbase_enabled": True})
        with patch.object(c, "_operator_key", return_value="op"):
            with c.compat_on(ctx):
                self.assertTrue(state["flags.compat_steel_enabled"])
        self.assertEqual(puts, [("flags.compat_steel_enabled", True), ("flags.compat_steel_enabled", False)])

    def test_put_back_even_when_the_check_fails(self):
        ctx, puts, state = fake_ctx({})
        with patch.object(c, "_operator_key", return_value="op"):
            with self.assertRaises(Fail):
                with c.compat_on(ctx):
                    raise Fail("flow failed")
        self.assertFalse(state["flags.compat_browserbase_enabled"])
        self.assertFalse(state["flags.compat_steel_enabled"])

    def test_off_without_an_operator_credential_skips(self):
        ctx, puts, _ = fake_ctx({}, admin=False)
        with patch.object(c, "_operator_key", return_value=None):
            with self.assertRaises(Skip):
                with c.compat_on(ctx):
                    pass
        self.assertEqual(puts, [])


class SdkDir(unittest.TestCase):
    def test_a_named_directory_without_the_packages_skips(self):
        with tempfile.TemporaryDirectory() as d, patch.dict(os.environ, {"GIGA_COMPAT_BROWSERS_DIR": d}):
            with self.assertRaises(Skip):
                c.sdk_dir()

    def test_a_named_directory_with_the_packages_is_used(self):
        with tempfile.TemporaryDirectory() as d, patch.dict(os.environ, {"GIGA_COMPAT_BROWSERS_DIR": d}):
            for p in c.PACKAGES:
                os.makedirs(os.path.join(d, "node_modules", p.rsplit("@", 1)[0]))
            self.assertEqual(c.sdk_dir(), d)


class SdkDirWithoutNpm(unittest.TestCase):
    """The bench's load lane has node and bun but no npm (gate 011ec326c: browsers.set_content skipped there)."""

    def _which(self, have):
        return lambda name: f"/usr/bin/{name}" if name in have else None

    def test_without_npm_a_caller_that_does_not_ask_for_bun_still_skips(self):
        with tempfile.TemporaryDirectory() as home, patch.dict(os.environ, {"HOME": home}), \
                patch.object(c.shutil, "which", self._which({"bun", "node"})), \
                patch.object(c.subprocess, "run") as run:
            with self.assertRaisesRegex(Skip, "no npm on PATH"):
                c.sdk_dir(("playwright-core@1.65.1",), env="GIGA_TEST_UNSET_DIR")
            run.assert_not_called()

    def test_without_npm_bun_installs_for_a_caller_that_asks(self):
        calls = []

        def fake_run(cmd, cwd, **kw):
            calls.append((cmd, cwd))
            os.makedirs(os.path.join(cwd, "node_modules", "playwright-core"))
            return subprocess.CompletedProcess(cmd, 0, "", "")

        with tempfile.TemporaryDirectory() as home, patch.dict(os.environ, {"HOME": home}), \
                patch.object(c.shutil, "which", self._which({"bun", "node"})), \
                patch.object(c.subprocess, "run", side_effect=fake_run):
            d = c.sdk_dir(("playwright-core@1.65.1",), env="GIGA_TEST_UNSET_DIR", bun_ok=True)
        self.assertEqual(calls[0][0], ["/usr/bin/bun", "add", "--exact", "playwright-core@1.65.1"])
        self.assertEqual(calls[0][1], d)

    def test_a_bun_install_that_leaves_the_package_out_skips(self):
        with tempfile.TemporaryDirectory() as home, patch.dict(os.environ, {"HOME": home}), \
                patch.object(c.shutil, "which", self._which({"bun"})), \
                patch.object(c.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, "", "")):
            with self.assertRaisesRegex(Skip, "left out playwright-core"):
                c.sdk_dir(("playwright-core@1.65.1",), env="GIGA_TEST_UNSET_DIR", bun_ok=True)

    def test_npm_is_still_preferred_when_present(self):
        calls = []

        def fake_run(cmd, cwd, **kw):
            calls.append(cmd)
            os.makedirs(os.path.join(cwd, "node_modules", "playwright-core"))
            return subprocess.CompletedProcess(cmd, 0, "", "")

        with tempfile.TemporaryDirectory() as home, patch.dict(os.environ, {"HOME": home}), \
                patch.object(c.shutil, "which", self._which({"npm", "bun"})), \
                patch.object(c.subprocess, "run", side_effect=fake_run):
            c.sdk_dir(("playwright-core@1.65.1",), env="GIGA_TEST_UNSET_DIR", bun_ok=True)
        self.assertEqual(calls[0][0], "/usr/bin/npm")

    def test_set_content_asks_for_bun(self):
        import inspect
        import checks_browsers_set_content as sc
        self.assertIn("bun_ok=True", inspect.getsource(sc.browsers_set_content))


class MoreVendors(unittest.TestCase):
    def test_anchor_profiles_by_name_are_parsed_for_cleanup(self):
        r = c.parse_flow("CREATED brw_K\nANCHOR_PROFILE anchor-e2e1 x\nPASS  kernel.browsers.create\ndone: 0 failed\n")
        self.assertEqual([r["created"], r["anchor_profiles"], len(r["passed"])], [["brw_K"], ["anchor-e2e1 x"], 1])

    def test_the_four_flags_are_switched_on_and_back_by_their_own_probes(self):
        ctx, puts, state = fake_ctx({"flags.compat_kernel_enabled": True}, probes=c.MORE_PROBES)
        with patch.object(c, "_operator_key", return_value="op"):
            with c.compat_on(ctx, c.MORE_PROBES):
                self.assertTrue(all(state[f] for f in c.MORE_FLAGS))
        self.assertEqual(sorted(f for f, v in puts if v), sorted(f for f in c.MORE_FLAGS if f != "flags.compat_kernel_enabled"))
        self.assertEqual(sorted(f for f, v in puts if not v), sorted(f for f in c.MORE_FLAGS if f != "flags.compat_kernel_enabled"))

    def test_its_own_sdk_directory(self):
        with tempfile.TemporaryDirectory() as d, patch.dict(os.environ, {"GIGA_COMPAT_BROWSERS_MORE_DIR": d}):
            with self.assertRaises(Skip):
                c.sdk_dir(c.MORE_PACKAGES, "GIGA_COMPAT_BROWSERS_MORE_DIR")
            for p in c.MORE_PACKAGES:
                os.makedirs(os.path.join(d, "node_modules", p.rsplit("@", 1)[0]))
            self.assertEqual(c.sdk_dir(c.MORE_PACKAGES, "GIGA_COMPAT_BROWSERS_MORE_DIR"), d)

    def test_registered(self):
        chk = REGISTRY["compat.kernel_browseruse_hyperbrowser_anchor_sdk"]
        self.assertEqual([chk.kind, chk.serial], ["correctness", True])


class Registered(unittest.TestCase):
    def test_the_check_is_registered_as_a_serial_heavy_correctness_check(self):
        chk = REGISTRY["compat.browserbase_steel_sdk"]
        self.assertEqual(chk.kind, "correctness")
        self.assertTrue(chk.serial)


def contract_ctx(*, refuse=True, check_key=True):
    """A target whose compat surfaces are on and answer as compat/browsers does; `refuse`/`check_key` off break it."""
    profiles, deleted, calls = set(), [], []

    def req(method, path, body=None, headers=None, **kw):
        calls.append((method, path))
        # browsers_on's and compat_on's probes (a Bearer key, no vendor header): both on.
        if path == "/v1/browsers?limit=1" or (path in c.PROBES.values() and set(headers or {}) == {"Authorization"}):
            return 200, [], 1
        if method == "DELETE" and path.startswith("/v1/browsers/"):
            deleted.append(path.rsplit("/", 1)[1])
            return 204, None, 1
        vendor = path.split("/")[2]
        key = (headers or {}).get("X-BB-API-Key") or (headers or {}).get("steel-api-key")
        if check_key and key != "pt_live_k":
            return 401, {"message": "invalid API key"}, 1
        rest = path[len(f"/compat/{vendor}"):]
        if rest == "/v1/contexts" and method == "POST":
            profiles.add("bpf_1")
            return 201, {"id": "bpf_1"}, 1
        if rest == "/v1/contexts/bpf_1":
            if method == "DELETE":
                profiles.discard("bpf_1")
                return 204, None, 1
            return (200, {"id": "bpf_1"}, 1) if "bpf_1" in profiles else (404, {"message": "no such profile"}, 1)
        if rest == "/v1/sessions" and method == "GET":
            return 200, ([] if vendor == "browserbase" else {"sessions": []}), 1
        if rest == "/v1/sessions" and method == "POST":
            if refuse:
                field = "browserSettings.blockAds" if vendor == "browserbase" else "userAgent"
                return 400, {"message": f"{field} is not supported on Platinum"}, 1
            return 201, {"id": "brw_made"}, 1
        raise AssertionError((method, path))
    ctx = Mock()
    ctx.req.side_effect = req
    ctx.t.key = "pt_live_k"
    ctx.t.meta = {}
    return ctx, deleted, calls


class Contract(unittest.TestCase):
    def test_a_surface_that_answers_as_the_sdks_expect_passes(self):
        ctx, deleted, calls = contract_ctx()
        c.browserbase_steel_contract(ctx)
        self.assertEqual(deleted, [])
        self.assertIn(("DELETE", "/compat/browserbase/v1/contexts/bpf_1"), calls)

    def test_a_refused_field_that_makes_a_browser_fails_and_deletes_it(self):
        ctx, deleted, _ = contract_ctx(refuse=False)
        with self.assertRaises(Fail):
            REGISTRY["compat.browserbase_steel_contract"].fn(ctx)
        self.assertEqual(deleted, ["brw_made"])

    def test_a_wrong_key_that_is_accepted_fails(self):
        ctx, _, _ = contract_ctx(check_key=False)
        with self.assertRaises(Fail) as e:
            REGISTRY["compat.browserbase_steel_contract"].fn(ctx)
        self.assertIn("wrong key", str(e.exception))

    def test_registered_light_and_serial(self):
        chk = REGISTRY["compat.browserbase_steel_contract"]
        self.assertEqual((chk.kind, chk.cost, chk.serial), ("correctness", "light", True))


def more_ctx(refuse=True, check_key=True):
    """A target whose four newer vendors answer as their SDKs do; every call is recorded."""
    deleted = []

    def req(method, path, body=None, headers=None, **kw):
        h = {k.lower(): v for k, v in (headers or {}).items()}
        if path == "/v1/browsers?limit=1" or (method == "GET" and path in c.MORE_PROBES.values() and set(h) == {"authorization"} and h["authorization"] == "Bearer pt_live_k"):
            return 200, [], 1
        if method == "DELETE" and path.startswith("/v1/browsers/"):
            deleted.append(path.rsplit("/", 1)[1])
            return 204, None, 1
        key = h.get("x-browser-use-api-key") or h.get("x-api-key") or h.get("anchor-api-key") or (h.get("authorization") or "")[7:]
        if check_key and key != "pt_live_k":
            return 401, {"message": "invalid API key"}, 1
        if method == "GET":
            if path == "/compat/kernel/browsers":
                return 200, [], 1
            if path == "/compat/browser-use/api/v4/browsers":
                return 200, {"items": []}, 1
            if path == "/compat/hyperbrowser/api/sessions":
                return 200, {"sessions": []}, 1
            if path == "/compat/anchor/v1/sessions":
                return 200, {"data": {"sessions": []}}, 1
        if method == "POST":
            if not refuse:
                return 201, {"session_id": "brw_made"}, 1
            words = {"/compat/kernel/browsers": (400, "viewport.refresh_rate"), "/compat/browser-use/api/v4/browsers": (422, "proxyCountryCode"),
                     "/compat/hyperbrowser/api/session": (400, "device"), "/compat/anchor/v1/sessions": (400, "browser.adblock.active")}
            code, word = words[path]
            return code, {"message": f"{word} is not supported on Platinum"}, 1
        raise AssertionError((method, path))
    ctx = Mock()
    ctx.req.side_effect = req
    ctx.t.key = "pt_live_k"
    ctx.t.meta = {}
    return ctx, deleted


class MoreContract(unittest.TestCase):
    def test_four_surfaces_that_answer_as_the_sdks_expect_pass(self):
        ctx, deleted = more_ctx()
        c.kernel_browseruse_hyperbrowser_anchor_contract(ctx)
        self.assertEqual(deleted, [])

    def test_a_refused_field_that_makes_a_browser_fails_and_deletes_it(self):
        ctx, deleted = more_ctx(refuse=False)
        with self.assertRaises(Fail):
            REGISTRY["compat.kernel_browseruse_hyperbrowser_anchor_contract"].fn(ctx)
        self.assertEqual(deleted, ["brw_made"])

    def test_a_wrong_key_that_is_accepted_fails(self):
        ctx, _ = more_ctx(check_key=False)
        with self.assertRaises(Fail) as e:
            REGISTRY["compat.kernel_browseruse_hyperbrowser_anchor_contract"].fn(ctx)
        self.assertIn("wrong key", str(e.exception))

    def test_registered_light_and_serial(self):
        chk = REGISTRY["compat.kernel_browseruse_hyperbrowser_anchor_contract"]
        self.assertEqual((chk.kind, chk.cost, chk.serial), ("correctness", "light", True))


if __name__ == "__main__":
    unittest.main()
