"""A staged Giga tree resolves only its exact candidate from the existing mirror."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import checks_stateful_refresh_egress as check
from core import Fail


class StagedCandidate(unittest.TestCase):
    def test_exact_revision_and_frozen_dependencies(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            repo, mirror = root / "repo", root / "repo.git"
            api = repo / "apps/api"
            api.mkdir(parents=True)
            (api / "marker").write_text("candidate")
            for name in ("sdk-ts", "mcp", "captcha-turnstile"):
                package = repo / "packages" / name
                package.mkdir(parents=True)
                (package / "package.json").write_text("{}")
            subprocess.run(["git", "init", "-q", str(repo)], check=True)
            subprocess.run(["git", "-C", str(repo), "add", "."], check=True)
            subprocess.run(["git", "-C", str(repo), "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
                            "commit", "-qm", "candidate"], check=True)
            revision = subprocess.check_output(["git", "-C", str(repo), "rev-parse", "HEAD"], text=True).strip()
            subprocess.run(["git", "clone", "-q", "--mirror", str(repo), str(mirror)], check=True)
            (api / "marker").write_text("uncommitted-other-revision")
            bun = root / "bun"
            bun.write_text('#!/bin/sh\n[ "$1" = install ] && [ "$2" = --frozen-lockfile ] || exit 3\n'
                           'mkdir -p node_modules/postgres\nprintf candidate-deps > node_modules/postgres/marker\n')
            bun.chmod(0o700)
            with patch.object(check, "REPO", root / revision), patch.object(check, "MIRROR", str(mirror)):
                with check.candidate_api(str(bun)) as candidate:
                    self.assertEqual((candidate / "marker").read_text(), "candidate")
                    self.assertEqual((candidate / "node_modules/postgres/marker").read_text(), "candidate-deps")
                    extracted = candidate
                self.assertFalse(extracted.exists())

    def test_missing_staged_sources_fail_before_live_guest(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(check, "REPO", Path(directory) / "not-a-revision"):
            with self.assertRaisesRegex(Fail, "candidate API sources/dependencies unavailable"):
                with check.candidate_api("bun"):
                    self.fail("missing sources must not yield an API directory")


if __name__ == "__main__":
    unittest.main()
