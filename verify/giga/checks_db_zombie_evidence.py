"""KRTX-5496: candidate reaper -> real Sentry transport in an owned Dev/lane guest.

No shared database, global flag or error ingestion endpoint is touched. The
candidate uses synthetic rows and loopback Sentry; the separate Postgres
integration suite proves the query/termination boundary.
"""
from pathlib import Path
import subprocess
import tempfile
from urllib.parse import urlparse

import gutil as g
from core import Fail, Skip, check
from checks_ci_gitlab import lane_trees


@check("db.zombie_evidence_candidate", "db", kind="correctness", cost="heavy")
def candidate_evidence(ctx):
    """Default off, distinct states/null ages, 20-row cap, omitted count and live off-toggle."""
    if urlparse(ctx.t.api).hostname != "api-dev.platinum.dev" and not ctx.t.meta.get("lane"):
        raise Skip("candidate diagnostic execution is limited to Dev or the dedicated lane")
    bun = g.find_tool("bun")
    if not bun:
        raise Fail("candidate bundling needs Bun 1.4.2")
    version = subprocess.run([bun, "--version"], capture_output=True, text=True, timeout=10)
    if version.returncode or version.stdout.strip() != "1.4.2":
        raise Fail("candidate bundling needs the API CI pin Bun 1.4.2")
    source = g.find_in_repo("apps/api/src/db/zombieBackends.test.ts", extra=lane_trees(ctx))
    if not source:
        raise Fail("candidate source missing: set GIGA_REPO/PT_REPO to the candidate checkout")
    api = source.parents[2]
    installed = subprocess.run([bun, "install", "--frozen-lockfile"], cwd=api,
                               capture_output=True, text=True, timeout=180)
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
    ctx.exec(sid, "apt-get update -qq && DEBIAN_FRONTEND=noninteractive "
                  "apt-get install -y -qq curl unzip ca-certificates && "
                  "curl -fsSL https://bun.sh/install -o /tmp/pdev-bun-install.sh && "
                  "bash /tmp/pdev-bun-install.sh bun-v1.4.2", timeout_ms=180000)
    out, rc, _ = ctx.exec(sid, "$HOME/.bun/bin/bun --version && "
                         "$HOME/.bun/bin/bun test /tmp/pdev-zombie-evidence.test.js 2>&1",
                         timeout_ms=60000, check_rc=False)
    if rc != 0 or "4 pass" not in out or "0 fail" not in out or "21 expect() calls" not in out:
        raise Fail("candidate reaper transport boundary failed: " + out[-600:])
    ctx.note("candidate in an isolated live guest; synthetic DB rows and loopback Sentry, not shared CP rollout proof")
    ctx.metric("diagnostic_boundary_tests", 4)
    ctx.metric("retained_backend_samples", 20)
