"""Falsify Docker journey verdicts with actual controlled child processes.

The local provider is adversarial, not a Docker engine or Platinum guest.
Creation/catalogue transport is isolated; command exit and output are real.
"""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

import checks_flows as flows
import core


class DockerFlowOracleTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="docker-oracle-")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.bin = self.root / "bin"
        self.bin.mkdir()
        self.ctx = core.Ctx(core.Target("offline", "https://unit.invalid", "unused"), "docker-oracle")
        self.ctx.req = self.request
        self.commands = []

    def provider(self, greeting, exit_code):
        script = self.bin / "docker"
        script.write_text("#!/bin/sh\ncase \"$1\" in\ninfo) exit 0;;\nrun)\n" +
                          ("  printf 'Hello from Docker!\\n'\n" if greeting else "") +
                          f"  exit {exit_code};;\n*) exit 95;;\nesac\n")
        script.chmod(0o700)

    def request(self, method, path, body=None, **kwargs):
        if method == "GET" and path == "/v1/templates":
            return 200, [{"id": "tpl_local", "name": "kmod-ubuntu", "state": "ready"}], 0
        if method == "POST" and path == "/v1/sandboxes":
            return 201, {"id": "sbx_local", "state": "running"}, 0
        if method == "GET" and path == "/v1/sandboxes/sbx_local":
            return 200, {"id": "sbx_local", "state": "running"}, 0
        if method == "POST" and path == "/v1/sandboxes/sbx_local/exec":
            command = body["cmd"]
            allowed = (command == "true" or command.startswith("command -v docker ") or
                       command.startswith("docker info ") or command.startswith("docker run --rm hello-world"))
            if not allowed:
                raise AssertionError("refusing nonfixture command")
            result = subprocess.run(command, shell=True, cwd=self.root,
                                    env={**os.environ, "PATH": str(self.bin) + os.pathsep + os.environ["PATH"]},
                                    text=True, capture_output=True, timeout=5)
            self.commands.append((command, result.returncode, result.stdout, result.stderr))
            return 200, {"result": {"stdout": result.stdout, "stderr": result.stderr,
                                    "exit_code": result.returncode}}, 0
        raise AssertionError(f"refusing nonfixture request: {method} {path}")

    def test_container_failure_after_greeting_cannot_pass_the_journey(self):
        self.provider(greeting=True, exit_code=7)
        with self.assertRaises(core.Fail):
            flows.docker_in_sandbox(self.ctx)

    def test_successful_exit_without_expected_payload_cannot_pass_the_journey(self):
        self.provider(greeting=False, exit_code=0)
        with self.assertRaises(core.Fail):
            flows.docker_in_sandbox(self.ctx)
