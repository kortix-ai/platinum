"""telemetry.off_without_store is judged wherever it runs: on the control plane itself, or on a copy without the store."""
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import checks_telemetry
from core import Fail, Skip

ON = {"on": True, "ready": True, "schema": 4}


class OffWithoutStore(unittest.TestCase):
    def ask(self, itself, copy=None, name="lane", api="http://127.0.0.1:3000"):
        self.notes = []
        ctx = SimpleNamespace(t=SimpleNamespace(name=name, api=api), note=self.notes.append)
        with mock.patch.object(checks_telemetry, "_telemetry", return_value=itself), \
                mock.patch.object(checks_telemetry, "with_copy", return_value={"telemetry": copy}) as made:
            return checks_telemetry.telemetry_off_without_store(ctx), made

    def test_without_a_store_no_copy_is_made(self):
        _, made = self.ask({"on": False})
        made.assert_not_called()
        self.assertEqual(self.notes, [])

    def test_with_a_store_a_copy_without_its_settings_is_judged(self):
        _, made = self.ask(ON, {"on": False})
        self.assertIn("copy", self.notes[0])
        self.assertEqual(made.call_args.kwargs["without"], ["PT_TELEMETRY_"])

    def test_whatever_says_more_than_off_fails(self):
        for itself, copy in (({"on": False, "schema": 4}, None), (ON, ON), (ON, {"on": False, "ready": False}), (ON, "HTTP 500"), (ON, None)):
            with self.subTest(itself=itself, copy=copy), self.assertRaises(Fail):
                self.ask(itself, copy)

    def test_no_copy_on_production(self):
        with self.assertRaisesRegex(Skip, "production"):
            self.ask(ON, {"on": False}, name="prod", api="https://api.platinum.dev")


if __name__ == "__main__":
    unittest.main()
