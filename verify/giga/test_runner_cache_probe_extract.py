"""checks_runners' probes that cut run-job.sh's runner cache code out of the image (cache_code,
CACHE_CODE_SED) hold against the repo's own run-job.sh: the cut parses, defines ci_runner_cache, and the
probe run the way the guest runs it (`sh -c <probe>`) answers a refused port. A helper added between
`CI_CACHE_URL=` and ci_runner_cache must not leave the probe calling an undefined function, which only
a lane run would otherwise show."""
import os
import shutil
import subprocess
import unittest

import checks_runners as c

RUN_JOB_SH = os.path.normpath(os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", "..", "apps", "api", "src", "runners", "images", "run-job.sh"))


def probes():
    """Every probe in checks_runners that reads run-job.sh's cache code, with the repo's file in its place."""
    out = {}
    for name in ("REFUSED_PROBE", "CACHE_PROBE"):
        p = getattr(c, name, None)
        if isinstance(p, str) and c.CACHE_CODE_SED in p:
            out[name] = p.replace(c.RUN_JOB, RUN_JOB_SH)
    return out


class CacheCodeExtract(unittest.TestCase):
    def cut(self):
        r = subprocess.run(["sed", "-n", c.CACHE_CODE_SED, RUN_JOB_SH], capture_output=True, text=True, check=True)
        return r.stdout

    def test_the_cut_parses_and_defines_ci_runner_cache(self):
        code = self.cut()
        self.assertIn("\nci_runner_cache() {", "\n" + code)
        self.assertNotIn("ci_runner_cache ||", code)
        r = subprocess.run(["bash", "-n"], input=code, capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        r = subprocess.run(["bash", "-c", code + "\ndeclare -F ci_runner_cache"], capture_output=True, text=True)
        self.assertEqual(r.stdout.strip(), "ci_runner_cache", r.stderr)

    def test_probes_use_the_shared_cut(self):
        self.assertIn("REFUSED_PROBE", probes())
        for name, p in probes().items():
            self.assertIn(RUN_JOB_SH, p, name)

    @unittest.skipUnless(shutil.which("curl"), "run-job.sh skips the probe without curl")
    def test_refused_probe_answers_a_refused_port(self):
        # Port 1 on loopback: nothing listens, so curl is refused (7) at once.
        r = subprocess.run(["sh", "-c", probes()["REFUSED_PROBE"]], capture_output=True, text=True, timeout=60)
        out = r.stdout + r.stderr
        self.assertNotIn("command not found", out)
        self.assertIn("no runner cache at http://127.0.0.1:1/", out)
        self.assertRegex(out, r"ms=\d+")

    @unittest.skipUnless(shutil.which("curl"), "run-job.sh skips the probe without curl")
    def test_the_older_cut_still_works(self):
        # The cut the checks used before CACHE_CODE_SED, from `CI_CACHE_URL=` to the first bare `}`:
        # a check still holding it (on a branch, or a lane running another tree's verify) must still
        # get ci_runner_cache with its helpers, and a refused port must still answer at once.
        code = subprocess.run(["sed", "-n", "/^CI_CACHE_URL=$/,/^}$/p", RUN_JOB_SH],
                              capture_output=True, text=True, check=True).stdout
        r = subprocess.run(["bash", "-c", code + "\nCI_RUNNER_CACHE_URL=http://127.0.0.1:1/ ci_runner_cache"],
                           capture_output=True, text=True, timeout=60)
        out = r.stdout + r.stderr
        self.assertNotIn("command not found", out)
        self.assertIn("no runner cache at http://127.0.0.1:1/", out)



if __name__ == "__main__":
    unittest.main()
