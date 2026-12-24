"""KRTX-5496: candidate reaper -> real Sentry transport in an owned Dev/lane guest.

No shared database, global flag or error ingestion endpoint is touched. The
candidate uses synthetic rows and loopback Sentry; the separate Postgres
integration suite proves the query/termination boundary.
"""
from pathlib import Path
import re
import subprocess
import tempfile
from urllib.parse import urlparse

import gutil as g
from core import Fail, Skip, check
from checks_ci_gitlab import lane_trees


def tests_in(text):
    """The tests a bun test file declares (test( / it( at a line start)."""
    return len(re.findall(r"^\s*(?:test|it)\(", text, re.M))


def suite_passed(out, rc, want):
    """bun test's summary says every one of `want` tests passed, none failed, and something was asserted."""
    passed = re.search(r"^\s*(\d+) pass\s*$", out, re.M)
    expects = re.search(r"^\s*(\d+) expect\(\) calls\s*$", out, re.M)
    return (rc == 0 and want > 0 and bool(passed) and int(passed.group(1)) == want
            and bool(re.search(r"^\s*0 fail\s*$", out, re.M)) and bool(expects) and int(expects.group(1)) > 0)


@check("db.zombie_evidence_candidate", "db", kind="correctness", cost="heavy")
def candidate_evidence(ctx):
    """Default off, distinct states/null ages, 20-row cap, omitted count and live off-toggle."""
    if urlparse(ctx.t.api).hostname != "api-dev.platinum.dev" and not ctx.t.meta.get("lane"):
        raise Skip("candidate diagnostic execution is limited to Dev or the dedicated lane")
    bun = g.pinned_bun("1.4.2")
    source = g.find_in_repo("apps/api/src/db/zombieBackends.test.ts", extra=lane_trees(ctx))
    if not source:
        raise Fail("candidate source missing: set GIGA_REPO/PT_REPO to the candidate checkout")
    api = source.parents[2]
    installed = g.install_candidate(api, bun)
    if installed.returncode:
        raise Fail("candidate dependencies did not install: " + installed.stderr[-300:])
    with tempfile.TemporaryDirectory(prefix="pdev-zombie-evidence-") as directory:
        bundle = Path(directory) / "zombie-evidence.test.js"
        built = subprocess.run(
            [bun, "build", "--target=bun", "--external", "bun:test",
             "src/db/zombieBackends.test.ts", "--outfile", str(bundle)],
            cwd=api, capture_output=True, text=True, timeout=60)
        if built.returncode:
            raise Fail("candidate diagnostic did not bundle: " + built.stderr[-300:])
        sid, _ = ctx.create(name=f"pdev-krtx-5496-{ctx.run_id[-12:]}", shape=(1, 512, 4))
        g.put_file(ctx, sid, "/tmp/pdev-zombie-evidence.test.js", bundle.read_bytes())
    ctx.exec(sid, g.APT_UPDATE + " && DEBIAN_FRONTEND=noninteractive "
                  "apt-get install -y -qq curl unzip ca-certificates && "
                  "curl -fsSL https://bun.sh/install -o /tmp/pdev-bun-install.sh && "
                  "bash /tmp/pdev-bun-install.sh bun-v1.4.2", timeout_ms=180000)
    out, rc, _ = ctx.exec(sid, "$HOME/.bun/bin/bun --version && "
                         "$HOME/.bun/bin/bun test /tmp/pdev-zombie-evidence.test.js 2>&1",
                         timeout_ms=60000, check_rc=False)
    # The suite is the candidate's own: count its tests there rather than pinning a number, so a PR that adds one
    # (#4924: 4 -> 5 tests, 21 -> 23 expects) does not fail every gate while the suite is green.
    want = tests_in(source.read_text())
    if not suite_passed(out, rc, want):
        raise Fail(f"candidate reaper transport boundary failed (want {want} pass, 0 fail): " + out[-600:])
    ctx.note("candidate in an isolated live guest; synthetic DB rows and loopback Sentry, not shared CP rollout proof")
    ctx.metric("diagnostic_boundary_tests", want)
    ctx.metric("retained_backend_samples", 20)
