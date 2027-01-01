"""Local tests for checks_deep_volumes.stored_by_commit; they do not replace the live check."""
import unittest

import checks_deep_volumes as c


class StoredByCommit(unittest.TestCase):
    def test_every_save_on_the_host_by_commit(self):
        log = "\n".join([
            "2026/11/14 13:40:01 [vold] commit vc_A chunked: 24.1 MiB in 0.8 s, new=629 (21234567 B) dedup=12",
            "2026/11/14 13:40:09 [vold] commit vc_B behind: 1.2 MiB, new=41 (1234567 B) dedup=41",
            "2026/11/14 13:40:20 [vold] something else entirely",
        ])
        self.assertEqual(c.stored_by_commit(log), {"vc_A": (629, 12), "vc_B": (41, 41)})

    def test_the_last_line_of_a_commit_wins_and_empty_is_empty(self):
        log = "commit vc_A chunked: x new=1 (1 B) dedup=0\ncommit vc_A chunked: x new=5 (9 B) dedup=2"
        self.assertEqual(c.stored_by_commit(log), {"vc_A": (5, 2)})
        self.assertEqual(c.stored_by_commit(""), {})
        self.assertEqual(c.stored_by_commit(None), {})

    def test_the_regex_still_reads_what_the_explicit_save_reads(self):
        line = "commit vc_X chunked: 24 MiB new=670 (24000000 B) dedup=19"
        m = c.STORED_LINE.search(line)
        self.assertEqual((m.group(1), m.group(2), m.group(3)), ("vc_X", "670", "19"))


if __name__ == "__main__":
    unittest.main()
