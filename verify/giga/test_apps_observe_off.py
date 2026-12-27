"""Where an installation keeps nothing of its apps (checks_telemetry.NoStore): every check of a feature that needs the
telemetry store passes on that agreeing answer and notes it, and answers that disagree still fail."""
import sys
import unittest
from contextlib import contextmanager, nullcontext
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import checks_apps_observe as observe
import core
import checks_apps_telemetry as kept
import giga
from checks_telemetry import NoStore, passes_without_store
from core import Fail, Skip

REGISTRY = giga.load_checks()

OFF = (404, {"code": "telemetry_off"}, {})
QUIET, SAYS_ON = (200, {"features": {}}, {}), (200, {"features": {"appsTelemetry": True}}, {})
OBSERVE = ("apps.traces_list", "apps.traces_read", "apps.logs_search", "apps.logs_tail", "apps.logs_summary",
           "apps.requests_metrics", "apps.metrics_history", "apps.telemetry_usage", "apps.metrics_sampled")
STORE_CHECKS = OBSERVE + ("apps.logs_outlive_vm", "apps.last_log_lines", "apps.log_limits", "apps.platform_lines",
                          "apps.traces_strangers", "apps.traces_ingest", "apps.cli_traces",
                          "telemetry.store_ready", "telemetry.process_current")


WRAPPER = passes_without_store(lambda ctx: None).__code__


class Apps:
    made = []

    def call(self, method, path, body=None):
        return {"id": "app_x"}


@contextmanager
def apps_on(ctx):
    yield Apps()


class Wrapper(unittest.TestCase):
    def test_no_store_passes_with_a_note_and_nothing_else_does(self):
        notes = []
        c = SimpleNamespace(note=notes.append)

        def raises(e):
            def fn(ctx):
                raise e
            return passes_without_store(fn)
        self.assertIsNone(raises(NoStore("404 telemetry_off"))(c))
        self.assertEqual(notes, ["no store: 404 telemetry_off; nothing was stored or read"])
        with self.assertRaises(Fail):
            raises(Fail("a store that is wrong"))(c)
        with self.assertRaises(Skip):
            raises(Skip("no operator key"))(c)
        self.assertEqual(passes_without_store(lambda ctx: "ran")(c), "ran")

    def test_every_check_of_the_store_is_wrapped(self):
        for check_id in STORE_CHECKS:
            with self.subTest(check_id=check_id):
                fn = REGISTRY[check_id].fn
                self.assertIs(fn.__code__, WRAPPER, "a Skip here would leave its feature unproven on the lane")
                self.assertTrue(REGISTRY[check_id].doc, "the check keeps its own description")


class NoStoreAnswers(unittest.TestCase):
    def run_check(self, check_id, me, meta=None):
        notes = []
        c = SimpleNamespace(run_id="run-abcdef", t=SimpleNamespace(meta=meta or {}, name="lane"), note=notes.append,
                            req=lambda method, path, **kw: me if path == "/v1/auth/me" else OFF)
        with mock.patch.object(observe, "apps_on", apps_on):
            return REGISTRY[check_id].fn(c), notes

    def test_the_checks_pass_on_it_and_say_what_they_checked(self):
        for check_id in OBSERVE:
            with self.subTest(check_id=check_id):
                result, notes = self.run_check(check_id, QUIET)
                self.assertIsNone(result)
                self.assertRegex(notes[0], "^no store: .*404 telemetry_off.*nothing was stored or read$")

    def test_an_installation_that_says_on_and_off_fails(self):
        for check_id in OBSERVE:
            for me in (SAYS_ON, (500, {"error": "oops"}, {})):
                with self.subTest(check_id=check_id, me=me[0]), self.assertRaises(Fail):
                    self.run_check(check_id, me)

    def test_a_target_that_names_a_store_and_answers_off_fails(self):
        def off(ctx):
            raise NoStore("404 telemetry_off")
        with self.assertRaisesRegex(Fail, "names a store"):
            passes_without_store(off)(SimpleNamespace(t=SimpleNamespace(meta={"telemetry_write_url_file": "~/w"}), note=print))
        for check_id in OBSERVE:
            with self.subTest(check_id=check_id), self.assertRaises(Fail):
                self.run_check(check_id, QUIET, meta={"telemetry_write_url_file": "/nonexistent/telemetry-write-url"})

    def test_the_gate_records_a_pass_with_the_note(self):
        """Through core.run_check, as the gate runs it: status pass, and the note says only the store-less answer was checked."""
        target = SimpleNamespace(name="lane", meta={}, version="", not_applicable=lambda check_id: None,
                                 lacks=lambda needs: None, _lock=mock.MagicMock(), run_created=0)
        with mock.patch.object(core, "Ctx") as Ctx, mock.patch.object(observe, "apps_on", apps_on), \
                mock.patch.object(core, "delete_snapshots", lambda ctx: None), mock.patch.object(core, "settle_snapshots", lambda ctx, u: None):
            notes = []
            Ctx.return_value = SimpleNamespace(run_id="run-abcdef", t=target, note=notes.append, notes=notes, sandboxes=[],
                                               created=0, reserved=0, timings={}, metrics={}, calls=set(), rate_limited=[0, 0],
                                               cleanup_phase=nullcontext,
                                               req=lambda method, path, **kw: QUIET if path == "/v1/auth/me" else OFF)
            r = core.run_check(REGISTRY["apps.logs_search"], target, "run-abcdef")
        self.assertEqual(r["status"], "pass")
        self.assertRegex(r["notes"][0], "^no store: .*nothing was stored or read$")

    def test_kept_logs_say_no_store_only_when_both_agree(self):
        c = SimpleNamespace(req=lambda method, path, **kw: QUIET)
        self.assertIsInstance(kept._missing(c, OFF[1]), NoStore)
        c = SimpleNamespace(req=lambda method, path, **kw: SAYS_ON)
        self.assertIsInstance(kept._missing(c, OFF[1]), Fail)


if __name__ == "__main__":
    unittest.main()
