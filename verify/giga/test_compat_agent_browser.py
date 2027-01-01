"""Local oracle tests for checks_compat_agent_browser; they do not replace the live check."""
import unittest
from unittest.mock import Mock, patch

import checks_compat_agent_browser as c
from core import REGISTRY, Skip

SNAPSHOT = '- heading "giga lab" [ref=e1]\n- textbox "Name" [ref=e2]\n- combobox "Color" [ref=e3]\n- button "Submit" [ref=e5]\n'


class AgentBrowserCompat(unittest.TestCase):
    def test_registered_as_heavy_serial_compat(self):
        spec = REGISTRY["compat.agent_browser"]
        self.assertEqual((spec.kind, spec.cost, spec.serial), ("correctness", "heavy", True))

    def test_refs_are_read_from_the_snapshot(self):
        self.assertEqual(c.refs(SNAPSHOT), {"@NAME": "@e2", "@SUBMIT": "@e5"})
        self.assertEqual(c.refs("- link \"x\" [ref=e1]"), {})

    def test_the_plan_covers_the_core_commands_in_both_modes(self):
        for restricted in (False, True):
            verbs = {args[0] for _, args, _ in c.plan(restricted)}
            for v in ("snapshot", "fill", "click", "select", "check", "press", "hover", "scroll", "wait", "screenshot", "pdf",
                      "get", "eval", "tab", "frame", "network", "dialog", "console", "cookies", "storage", "state", "upload"):
                self.assertIn(v, verbs, (restricted, v))

    def test_only_cookie_reads_and_uploads_expect_the_refusal_and_only_in_restricted(self):
        full = [label for label, _, _ in c.plan(False) if label.endswith(" refused")]
        restricted = [label for label, _, _ in c.plan(True) if label.endswith(" refused")]
        self.assertEqual(full, [])
        self.assertEqual(restricted, ["upload refused", "cookies get refused", "state save refused"])

    def test_judge(self):
        self.assertIsNone(c.judge("get text", "x", 0, "has x", ""))
        self.assertIn("exit 1", c.judge("get text", None, 1, "", "boom"))
        self.assertIn("wanted 'x'", c.judge("get text", "x", 0, "nope", ""))
        refusal = 'CDP error (Network.getCookies): Network.getCookies is refused: this browser was created with cdp_access "restricted"'
        self.assertIsNone(c.judge("cookies get refused", c.REFUSED, 1, "", refusal))
        self.assertIn("wanted the restricted refusal", c.judge("cookies get refused", c.REFUSED, 0, "giga=v1", ""))
        self.assertIn("wanted the restricted refusal", c.judge("state save refused", c.REFUSED, 1, "", "network down"))

    def test_the_cdp_token_never_reaches_what_the_cli_records(self):
        cli = c._Cli("/bin/echo", "/tmp")
        rc, out, _, _ = cli.run("s", ["connect", "wss://3000-x.sbx.example/?t=secret.part"])
        self.assertEqual(rc, 0)
        self.assertNotIn("secret", out)

    def test_a_full_browser_reads_the_uploaded_size(self):
        full = {label: expect for label, _, expect in c.plan(False)}
        self.assertEqual(full["upload result"], f"file:up.txt:{len(c.UPLOAD)}")
        self.assertNotIn("upload result", {label for label, _, _ in c.plan(True)})

    def test_a_missing_cli_skips(self):
        with patch.object(c, "cli_path", return_value="/nonexistent/agent-browser"):
            with self.assertRaises(Skip):
                c.agent_browser_compat(Mock())


if __name__ == "__main__":
    unittest.main()
