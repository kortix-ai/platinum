"""browsers.live_clipboard_paste's /live drive is started once more when the viewer never became ready (release
gates 449daf4ae and 8b98a0f98 failed on that alone), and every other failure, or a second not-ready viewer, is the
answer as before."""
import inspect
import unittest

import browser_clipboard_ui as ui
from core import Fail


class Retry(unittest.TestCase):
    def setUp(self):
        self.addCleanup(setattr, ui, "_drive_once", ui._drive_once)
        self.calls, self.notes = [], []

    def drive(self, *outcomes):
        seq = list(outcomes)

        def once(*a):
            self.calls.append(a)
            o = seq.pop(0)
            if o is not None:
                raise o
        ui._drive_once = once
        return ui.drive_clipboard("http://127.0.0.1:1", "ws://x", True, None, note=self.notes.append)

    def test_a_viewer_that_never_became_ready_is_driven_once_more_and_noted(self):
        self.drive(ui.ViewerNotReady("live viewer never became ready"), None)
        self.assertEqual(len(self.calls), 2)
        self.assertIn("live viewer never became ready", self.notes[0])

    def test_a_second_not_ready_viewer_fails(self):
        with self.assertRaises(ui.ViewerNotReady):
            self.drive(ui.ViewerNotReady("a"), ui.ViewerNotReady("b"))
        self.assertEqual(len(self.calls), 2)

    def test_any_other_failure_is_not_driven_again(self):
        with self.assertRaises(Fail) as e:
            self.drive(Fail("the viewer did not deliver two trusted paste events"), None)
        self.assertNotIsInstance(e.exception, ui.ViewerNotReady)
        self.assertEqual((len(self.calls), self.notes), (1, []))

    def test_only_the_readiness_wait_raises_it_and_the_check_passes_its_notes(self):
        src = inspect.getsource(ui._drive_clipboard)
        self.assertEqual(src.count("ViewerNotReady"), 1)
        self.assertIn('"live viewer never became ready", ViewerNotReady)', src)
        import checks_browsers_live as live
        self.assertEqual(inspect.getsource(live.browsers_live_clipboard_paste).count("note=ctx.note"), 2)


if __name__ == "__main__":
    unittest.main()
