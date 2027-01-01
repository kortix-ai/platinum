"""Local tests for the verdicts of pty.terminal_size; they do not replace the live check."""
import unittest
from unittest.mock import Mock, patch

import checks_deep_process as c
from core import Fail, Skip


def verdict(size, ends, tail=b"\n3000\r\n"):
    """The check against a sandbox whose sized terminal says `size`, and whose terminals close with their shell, or not."""
    def connect(ctx, path, headers=None, timeout=20):
        return (400 if any(b in path for b in ("rows=0", "cols=1001", "rows=wide")) else 101), Mock(), b""

    def read(sock, rest, needle, timeout):
        return (True, b"is " + size + b" wide\r\n", False) if needle == b" wide\r\n" else (False, tail, ends)

    with patch.object(c, "_box", return_value="sbx_t"), patch.object(c, "_ws_connect", connect), \
            patch.object(c, "_ws_send"), patch.object(c, "_ws_read_until", read):
        return c.terminal_size(Mock())


class TerminalSizeVerdicts(unittest.TestCase):
    def test_a_new_guest_in_the_size_that_was_asked_for_passes(self):
        self.assertIsNone(verdict(b"50 180", True))

    def test_only_an_old_guest_is_a_skip(self):
        with self.assertRaises(Skip):
            verdict(b"24 80", False)

    def test_a_size_that_a_new_guest_did_not_get_is_a_fail(self):
        for size in (b"24 80", b"180 50"):
            with self.assertRaises(Fail):
                verdict(size, True)

    def test_a_terminal_that_outlives_its_shell_or_loses_output_is_a_fail(self):
        with self.assertRaises(Fail):
            verdict(b"50 180", False)
        with self.assertRaises(Fail):
            verdict(b"50 180", True, tail=b"2990\r\n")


if __name__ == "__main__":
    unittest.main()
