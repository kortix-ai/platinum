"""KRTX-5758: candidate metadata -> real Sentry transport in an owned Dev/lane guest.

No shared database, global flag or error ingestion endpoint is touched. The
candidate uses only loopback file API refusals and a loopback Sentry sink.
"""
from pathlib import Path
import subprocess
import tempfile
from urllib.parse import urlparse

import gutil as g
from core import Fail, Skip, check
from checks_ci_gitlab import lane_trees


@check("vol.metadata_evidence_candidate", "vol", kind="correctness", cost="heavy")
def candidate_evidence(ctx):
    """Default off, refusal classification, privacy, suppression, failover and HTTP error mapping."""
    if urlparse(ctx.t.api).hostname != "api-dev.platinum.dev" and not ctx.t.meta.get("lane"):
        raise Skip("candidate diagnostic execution is limited to Dev or the dedicated lane")
    bun = g.find_tool("bun")
    if not bun:
        raise Fail("candidate bundling needs Bun 1.4.2")
    version = subprocess.run([bun, "--version"], capture_output=True, text=True, timeout=10)
    if version.returncode or version.stdout.strip() != "1.4.2":
        raise Fail("candidate bundling needs the API CI pin Bun 1.4.2")
    source = g.find_in_repo("apps/api/src/vol/sharedfsEvidence.test.ts", extra=lane_trees(ctx))
    if not source:
        raise Fail("candidate source missing: set GIGA_REPO/PT_REPO to the candidate checkout")
    api = source.parents[2]
    installed = subprocess.run([bun, "install", "--frozen-lockfile"], cwd=api,
                               capture_output=True, text=True, timeout=180)
    if installed.returncode:
        raise Fail("candidate dependencies did not install: " + installed.stderr[-300:])
    with tempfile.TemporaryDirectory(prefix="pdev-metadata-evidence-") as directory:
        bundle = Path(directory) / "metadata-evidence.test.js"
        built = subprocess.run(
            [bun, "build", "--target=bun", "--external", "bun:test",
             "src/vol/sharedfsEvidence.test.ts", "--outfile", str(bundle)],
            cwd=api, capture_output=True, text=True, timeout=60)
        if built.returncode:
            raise Fail("candidate diagnostic did not bundle: " + built.stderr[-300:])
        sid, _ = ctx.create(name=f"pdev-krtx-5758-{ctx.run_id[-12:]}", shape=(1, 512, 4))
        g.put_file(ctx, sid, "/tmp/pdev-metadata-evidence.test.js", bundle.read_bytes())
    ctx.exec(sid, "apt-get update -qq && DEBIAN_FRONTEND=noninteractive "
                  "apt-get install -y -qq curl unzip ca-certificates && "
                  "curl -fsSL https://bun.sh/install -o /tmp/pdev-bun-install.sh && "
                  "bash /tmp/pdev-bun-install.sh bun-v1.4.2", timeout_ms=180000)
    out, rc, _ = ctx.exec(sid, "$HOME/.bun/bin/bun --version && "
                         "$HOME/.bun/bin/bun test /tmp/pdev-metadata-evidence.test.js 2>&1",
                         timeout_ms=60000, check_rc=False)
    if rc != 0 or "5 pass" not in out or "0 fail" not in out or "45 expect() calls" not in out:
        raise Fail("candidate metadata transport boundary failed: " + out[-600:])
    ctx.note("candidate in an isolated live guest; loopback file API and Sentry, not shared CP rollout proof")
    ctx.metric("diagnostic_boundary_tests", 5)
    ctx.metric("retained_diagnostic_fields", 12)
