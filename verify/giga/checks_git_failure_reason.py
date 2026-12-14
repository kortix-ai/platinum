"""KRTX-3840: the candidate's actual host handler on a disposable live guest.

Build the candidate's static command-boundary test binary, upload it through the
live files API, then execute only its Git regression. Git/nice/ionice and HTTP
completion are real; Sentry records locally. The test intercepts Podman/sudo,
redirects caches and HOME, and asserts both cleanup paths stay isolated.
This never changes a shared host flag or reads another tenant's build.
"""
import os
from pathlib import Path
import subprocess
import tempfile

import gutil as g
from core import Fail, check

MODULE = Path(__file__).resolve().parents[2] / "hosts/host-agent"


@check("template.git_failure_reason_candidate", "template", kind="correctness", cost="heavy")
def candidate_reason(ctx):
    """Real Git -> candidate handler -> captured alert -> completion; enabled, off and old payloads."""
    with tempfile.TemporaryDirectory(prefix="pdev-git-boundary-") as directory:
        binary = Path(directory) / "git-boundary.test"
        built = subprocess.run(
            ["go", "test", "-c", "-ldflags=-s -w", "-o", str(binary), "./cmd/host-agent"],
            cwd=MODULE, env={**os.environ, "CGO_ENABLED": "0", "GOOS": "linux", "GOARCH": "amd64"},
            capture_output=True, text=True, timeout=300)
        if built.returncode:
            raise Fail("candidate handler binary did not build: " + built.stderr[-300:])
        sid, _ = ctx.create(name=f"pdev-krtx-3840-{ctx.run_id[-12:]}", shape=(1, 512, 4))
        ctx.exec(sid, "command -v git >/dev/null && command -v ionice >/dev/null || "
                      "(apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq git util-linux)",
                 timeout_ms=300000)
        g.put_file(ctx, sid, "/tmp/pdev-git-boundary.test", binary.read_bytes())
    out, rc, _ = ctx.exec(sid, "chmod 700 /tmp/pdev-git-boundary.test && "
                         "/tmp/pdev-git-boundary.test -test.v -test.run '^TestGitFailureReason'",
                         timeout_ms=60000, check_rc=False)
    if rc != 0 or "--- PASS: TestGitFailureReasonAtCommandBoundary" not in out or "\nPASS\n" not in out:
        raise Fail("candidate handler boundary failed: " + out[-600:])
    ctx.note("candidate handler in an isolated live guest, not shared-host rollout proof; 2 safe reasons; off/absent unchanged")
    ctx.metric("safe_git_reasons", 2)
