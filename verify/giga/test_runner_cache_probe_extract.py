"""checks_runners' probes that cut run-job.sh's runner cache code out of the image (cache_code,
CACHE_CODE_SED) hold against the repo's own run-job.sh and against a run-job.sh whose ci_runner_cache
has helpers between it and `CI_CACHE_URL=` (the shape that made the older cut, to the first bare `}`,
leave the probe saying "ci_runner_cache: command not found" on the lane). Each probe runs the way the
guest runs it (`sh -c <probe>`)."""
import os
import shutil
import subprocess
import tempfile
import unittest

import checks_runners as c

RUN_JOB_SH = os.path.normpath(os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", "..", "apps", "api", "src", "runners", "images", "run-job.sh"))

# run-job.sh's cache code cut down to that shape: a helper with a bare closing brace before ci_runner_cache.
WITH_HELPERS = """#!/bin/bash
CI_CACHE_URL=
ci_cache_healthy() {
  curl -fsS --connect-timeout 1 --max-time 2 "${1}healthz" >/dev/null 2>&1
}
ci_runner_cache() {
  [ "${CI_RUNNER_CACHE:-1}" != 0 ] || { echo "run-job: CI_RUNNER_CACHE=0: no runner cache probe; actions/cache goes to GitHub" >&2; return 0; }
  local url="${CI_RUNNER_CACHE_URL:-}"
  if ci_cache_healthy "$url"; then CI_CACHE_URL="$url"; return 0; fi
  echo "run-job: no runner cache at $url; actions/cache goes to GitHub" >&2
}
ci_runner_cache || echo "run-job: warn: runner cache setup failed; continuing without it" >&2
"""


def probes(run_job):
    """Every probe in checks_runners that reads run-job.sh's cache code, reading run_job instead."""
    out = {}
    for name in ("REFUSED_PROBE", "CACHE_PROBE"):
        p = getattr(c, name)
        if c.CACHE_CODE_SED in p:
            out[name] = p.replace(c.RUN_JOB, run_job)
    return out


class CacheCodeExtract(unittest.TestCase):
    def setUp(self):
        d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, d, True)
        self.helpers = os.path.join(d, "run-job.sh")
        with open(self.helpers, "w") as f:
            f.write(WITH_HELPERS)

    def test_both_probes_use_the_shared_cut(self):
        self.assertEqual(sorted(probes(RUN_JOB_SH)), ["CACHE_PROBE", "REFUSED_PROBE"])

    def test_the_cut_parses_and_defines_ci_runner_cache(self):
        for rj in (RUN_JOB_SH, self.helpers):
            code = subprocess.run(["sed", "-n", c.CACHE_CODE_SED, rj], capture_output=True, text=True, check=True).stdout
            self.assertNotIn("ci_runner_cache ||", code, rj)
            r = subprocess.run(["bash", "-c", code + "\ndeclare -F ci_runner_cache"], capture_output=True, text=True)
            self.assertEqual(r.stdout.strip(), "ci_runner_cache", (rj, r.stderr))

    @unittest.skipUnless(shutil.which("curl"), "run-job.sh skips the probe without curl")
    def test_refused_probe_answers_a_refused_port(self):
        # Port 1 on loopback: nothing listens, so curl is refused (7) at once.
        for rj in (RUN_JOB_SH, self.helpers):
            r = subprocess.run(["sh", "-c", probes(rj)["REFUSED_PROBE"]], capture_output=True, text=True, timeout=60)
            out = r.stdout + r.stderr
            self.assertNotIn("command not found", out, rj)
            self.assertIn("no runner cache at http://127.0.0.1:1/", out, rj)
            self.assertRegex(out, r"ms=\d+")

    def test_skip_probe_skips(self):
        for rj in (RUN_JOB_SH, self.helpers):
            r = subprocess.run(["sh", "-c", probes(rj)["CACHE_PROBE"]], capture_output=True, text=True, timeout=60)
            out = r.stdout + r.stderr
            self.assertNotIn("command not found", out, rj)
            self.assertIn("CI_RUNNER_CACHE=0: no runner cache probe", out, rj)

    @unittest.skipUnless(shutil.which("curl"), "run-job.sh skips the probe without curl")
    def test_the_older_cut_still_works_on_the_repos_run_job(self):
        # The cut the checks used before CACHE_CODE_SED, from `CI_CACHE_URL=` to the first bare `}`:
        # a check still holding it (a lane running another tree's verify) must still get ci_runner_cache
        # with its helpers from this tree's run-job.sh (its helpers end in a tagged brace).
        code = subprocess.run(["sed", "-n", "/^CI_CACHE_URL=$/,/^}$/p", RUN_JOB_SH],
                              capture_output=True, text=True, check=True).stdout
        r = subprocess.run(["bash", "-c", code + "\nCI_RUNNER_CACHE_URL=http://127.0.0.1:1/ ci_runner_cache"],
                           capture_output=True, text=True, timeout=60)
        out = r.stdout + r.stderr
        self.assertNotIn("command not found", out)
        self.assertIn("no runner cache at http://127.0.0.1:1/", out)


if __name__ == "__main__":
    unittest.main()
