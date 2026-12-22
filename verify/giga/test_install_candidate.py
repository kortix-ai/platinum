"""gutil.install_candidate: installs of one candidate tree run one at a time; different trees do not wait."""
import os
import stat
import tempfile
import threading
import time
import unittest

import gutil as g


def fake_bun(dirname, log):
    """A 'bun' that appends start/end lines (with its cwd) to `log` and sleeps 0.3 s between them."""
    path = os.path.join(dirname, "bun")
    with open(path, "w") as f:
        f.write(f"#!/bin/sh\necho \"start $(pwd) $(date +%s.%N)\" >> {log}\nsleep 0.3\necho \"end $(pwd) $(date +%s.%N)\" >> {log}\n")
    os.chmod(path, os.stat(path).st_mode | stat.S_IEXEC)
    return path


def spans(log):
    open_at, out = {}, []
    with open(log) as f:
        for line in f:
            kind, cwd, t = line.split()
            if kind == "start":
                open_at.setdefault(cwd, []).append(float(t))
            else:
                out.append((cwd, open_at[cwd].pop(0), float(t)))
    return out


class InstallCandidate(unittest.TestCase):
    def run_two(self, a, b):
        with tempfile.TemporaryDirectory() as d:
            log = os.path.join(d, "log")
            bun = fake_bun(d, log)
            res = []
            threads = [threading.Thread(target=lambda api=api: res.append(g.install_candidate(api, bun))) for api in (a, b)]
            t0 = time.monotonic()
            for t in threads:
                t.start()
            for t in threads:
                t.join()
            self.assertEqual([r.returncode for r in res], [0, 0])
            return spans(log), time.monotonic() - t0

    def test_one_tree_installs_one_at_a_time(self):
        with tempfile.TemporaryDirectory() as api:
            (s1, s2), took = self.run_two(api, api)
            first, second = sorted([s1, s2], key=lambda s: s[1])
            self.assertGreaterEqual(second[1], first[2], "the second install started before the first ended")
            self.assertGreaterEqual(took, 0.6)

    def test_two_trees_do_not_wait_for_each_other(self):
        with tempfile.TemporaryDirectory() as a, tempfile.TemporaryDirectory() as b:
            (s1, s2), took = self.run_two(a, b)
            self.assertLess(max(s1[1], s2[1]), min(s1[2], s2[2]), "two trees did not install side by side")
            self.assertLess(took, 0.55)


if __name__ == "__main__":
    unittest.main()
