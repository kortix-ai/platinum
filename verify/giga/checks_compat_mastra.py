"""The published Mastra provider (@platinum-dev/mastra, packages/mastra) against this control plane, driven the way a
Mastra user drives it: commands (exit code, create-time and per-call env, a timeout, a streamed managed process) and
the workspace filesystem, whose files the commands see.

It tests the npm release, not this tree: the bench stages no TypeScript package, and what a Mastra user installs is
the release. The provider lives outside the repo in its own directory, apart from /opt/giga-sdk's shared node_modules
(which pins an older @platinum-dev/sdk). Pinned exactly, provisioned once per provider release:
    mkdir -p /opt/giga-sdk/mastra && cd /opt/giga-sdk/mastra && printf '{"private":true,"type":"module"}' > package.json
    bun add --exact @platinum-dev/mastra@0.1.0 @mastra/core@1.85.0
GIGA_MASTRA_DIR overrides the directory, which stays read-only to the lane: the flow (compat_mastra_flow.mjs) is copied
into a private temp directory whose node_modules links to the provider's, so the repo's copy always runs and Node
resolves the pinned packages. A missing directory or node Skips.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import tempfile

from core import Fail, Skip, check

HERE = os.path.dirname(os.path.abspath(__file__))
FLOW = os.path.join(HERE, "compat_mastra_flow.mjs")


def mastra_dir() -> str:
    return os.environ.get("GIGA_MASTRA_DIR", "/opt/giga-sdk/mastra")


def stage_flow(provider_dir: str, into: str) -> str:
    """Copy the flow into `into` next to a node_modules link to the provider's; return the flow's path there."""
    os.symlink(os.path.join(provider_dir, "node_modules"), os.path.join(into, "node_modules"))
    dst = os.path.join(into, "compat_mastra_flow.mjs")
    shutil.copyfile(FLOW, dst)
    return dst


def parse_flow(stdout: str) -> tuple[list[str], dict | None]:
    """(sandbox ids the flow created, its RESULT object or None)."""
    created, result = [], None
    for line in stdout.splitlines():
        if line.startswith("CREATED "):
            created.append(line.split()[1])
        elif line.startswith("RESULT "):
            result = json.loads(line[len("RESULT "):])
    return created, result


def flow_errors(r: dict) -> list[str]:
    """What the flow observed that a correct provider would not."""
    errs = []
    ex = r.get("execute") or {}
    if ex.get("exitCode") != 3 or ex.get("stdout") != "hello mastra x1\n":
        errs.append(f"execute: wanted 'hello mastra x1' (create-time env + per-call env) and exit 3, got {ex}")
    to = r.get("timeout") or {}
    if to.get("exitCode") != 124 or not to.get("timedOut") or to.get("stdout") != "before\n":
        errs.append(f"a 1.5 s timeout on `sleep 20`: wanted exit 124, timedOut and the early output kept, got {to}")
    mg = r.get("managed") or {}
    if mg.get("exitCode") != 4 or mg.get("stdout") != "tick 1\ntick 2\ntick 3\n" or (mg.get("chunks") or 0) < 2:
        errs.append(f"managed process: wanted three streamed ticks and exit 4, got {mg}")
    f = r.get("files") or {}
    if f.get("content") != "giga-mastra\n" or f.get("listing") != ["a.txt"] or f.get("via_shell") != "giga-mastra\n":
        errs.append(f"file operations: wanted the written file read back, listed, and seen by a command, got {f}")
    if not r.get("destroyed"):
        errs.append("destroy did not return")
    return errs


@check("compat.mastra_provider", "compat", kind="correctness", cost="light")
def mastra_provider(ctx):
    """The npm @platinum-dev/mastra provider: commands (exit code, env, a 1.5 s timeout, a streamed managed process)
    and Workspace file operations that the commands see, in one Platinum sandbox it creates and destroys."""
    d = mastra_dir()
    if not os.path.isdir(os.path.join(d, "node_modules", "@platinum-dev", "mastra")):
        raise Skip(f"no @platinum-dev/mastra in {d} (see this module's docstring)")
    node = shutil.which("node")
    if not node:
        raise Skip("no node on PATH")
    ctx.reserve(1)
    env = {**os.environ, "GIGA_API": ctx.t.api, "GIGA_KEY": ctx.t.key, "GIGA_TEMPLATE": ctx.t.template,
           "GIGA_SHAPE": json.dumps(list(ctx.t.shape)), "GIGA_RUN": ctx.run_id}
    with tempfile.TemporaryDirectory(prefix="giga-mastra-") as run_dir:
        dst = stage_flow(d, run_dir)
        try:
            p = subprocess.run([node, dst], env=env, capture_output=True, text=True, timeout=600, cwd=run_dir)
        except subprocess.TimeoutExpired as e:
            created, _ = parse_flow(e.stdout.decode() if isinstance(e.stdout, bytes) else (e.stdout or ""))
            for sid in created:
                ctx.adopt(sid)
            raise Fail("the provider flow ran past 600 s")
    created, result = parse_flow(p.stdout)
    for sid in created:
        ctx.adopt(sid)  # giga deletes whatever the flow did not
    if p.returncode != 0 or result is None:
        tail = (p.stderr or p.stdout).strip().splitlines()[-3:]
        raise Fail(f"provider flow exit {p.returncode}: {' | '.join(tail)[:400]}")
    ctx.time("mastra_execute", result.get("execute_ms", 0))
    errs = flow_errors(result)
    if errs:
        raise Fail("; ".join(errs))
    ctx.note(f"{len(created)} sandbox; start {result.get('start_ms')} ms; execute {result['execute_ms']} ms")
