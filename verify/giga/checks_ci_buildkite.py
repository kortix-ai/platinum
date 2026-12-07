"""The Buildkite scaler (packages/ci-buildkite) against a live API: its cache paths are ones the API mounts.

The scaler mounts each configured cache at a guest path on every runner VM it creates. A path the API
refuses would make every create fail, so the scaler checks the paths at startup with a copy of the API's
guest mount rule (vol/paths.ts validateGuestMountPath). This check holds that copy to the live rule:

* for each path, the API's verdict is read from a create that cannot get past parsing (two mounts at
  the same path: a path the API refuses is refused as a mount_path, one it accepts is refused as an
  overlap), so no sandbox, volume or build is made;
* the scaler's verdict is its real startup (from source, under bun, `--once` with an unreachable
  Buildkite endpoint): exit 2 with a `--cache` error is a refusal, exit 0 is an accept;
* every path the API refuses must be refused by the scaler, and every path in the shipped
  examples/scaler.env.example must be accepted by both.

The scaler half needs bun (gutil.find_tool: PATH, then ~/.bun/bin, /usr/local/bin, /opt/*/...) and the package's
files beside this copy of verify/giga. The lane's giga can lack either (2026-12-05, PR 4036 at 70d89d925: skipped
with "no bun on PATH"), and a bun found there may not start. Then the check still holds the live API to the rule
over HTTP alone: every path in REFUSED must be refused and every path in ACCEPTED accepted, the same table the
scaler's startup check is held to here whenever it can run (and by packages/ci-buildkite/test/config.test.ts in
CI). Only a target with no volumes for this key is a Skip.
"""
import os
import pathlib
import re
import subprocess

import gutil as g
from core import Fail, Skip, check

CLI_REL = os.path.join("packages", "ci-buildkite", "src", "cli.ts")
EXAMPLE_REL = os.path.join("packages", "ci-buildkite", "examples", "scaler.env.example")

# Paths the API refuses (protected system directories, traversal, empty segments, a trailing slash)
# and paths it accepts. The first three are the ones the package's own docs used to ship.
REFUSED = [
    "/var/cache/deps", "/var/lib/docker", "/var/lib/buildkite-git-mirrors", "/root/.cache",
    "/usr/local/cache", "/etc/ci-cache", "/run/cache", "/cache/../var/deps", "/cache/./deps",
    "/cache//deps", "/cache/deps/",
]
ACCEPTED = ["/cache/deps", "/cache/docker", "/ci-cache/git-mirrors", "/workspace/.cache"]
PATHS = REFUSED + ACCEPTED


def example_paths(path=None):
    path = path or g.find_in_repo(EXAMPLE_REL)
    try:
        text = pathlib.Path(path).read_text() if path else ""
    except OSError:
        return []
    m = re.search(r"^PT_BK_CACHES=(.*)$", text, re.M)
    return [p.split(":")[1] for p in m.group(1).split(",") if p.count(":") >= 1] if m else []


def api_verdict(ctx, path):
    """'refused' or 'accepted' by the live API's mount path rule; nothing is created."""
    body = {"template": ctx.t.template, "metadata": {"giga_run": ctx.run_id},
            "volumes": [{"volume_id": "giga-bk-a", "mount_path": path}, {"volume_id": "giga-bk-b", "mount_path": path}]}
    code, b, _ = ctx.req("POST", "/v1/sandboxes", body, retry_503=False)
    if isinstance(b, dict) and isinstance(b.get("id"), str):
        ctx.adopt(b["id"])
        raise Fail(f"{path}: a create with two mounts at one path made sandbox {b['id']} (HTTP {code})")
    msg = str(b.get("error", "")) if isinstance(b, dict) else str(b)
    if code == 400 and "overlaps" in msg:
        return "accepted"
    if code == 400 and re.search(r"mount_path|mount path", msg):
        return "refused"
    if code in (404, 503) and "volume" in msg:
        raise Skip(f"volumes are not available to this key on the target: HTTP {code} {msg[:120]}")
    raise Fail(f"{path}: unexpected answer to the path probe: HTTP {code} {msg[:200]}")


def scaler_verdict(bun, cli, ctx, path):
    """'refused' or 'accepted' by the scaler's startup check, with the reason."""
    env = {k: v for k, v in os.environ.items() if not k.startswith(("PT_BK_", "BUILDKITE_", "PLATINUM_"))}
    argv = [bun, cli, "--once", "--platinum-url", ctx.t.api, "--platinum-key", ctx.t.key,
            "--agent-token", "giga-not-a-token", "--agent-endpoint", "http://127.0.0.1:9/v3",
            "--queue", "giga", "--cache", f"giga-{{queue}}:{path}"]
    try:
        p = subprocess.run(argv, env=env, capture_output=True, text=True, timeout=120, cwd=os.path.dirname(cli))
    except (OSError, ValueError) as e:   # the box could not start bun: not the scaler's verdict
        raise Skip(f"`{bun} {cli}` did not start: {type(e).__name__}: {e}") from e
    out = p.stderr + p.stdout
    if "started runners" in out or re.search(r"launched=[1-9]", out):
        raise Fail(f"{path}: the scaler started a runner with an unreachable Buildkite endpoint")
    if p.returncode == 2 and "--cache" in out:
        return "refused", out.strip().splitlines()[0][:200]
    if p.returncode == 0 and "scaler started" in out:
        return "accepted", ""
    tail = " | ".join(out.strip().splitlines()[-2:])[:300]
    raise Fail(f"{path}: scaler exit {p.returncode}: {tail}")


def scaler(ctx):
    """(bun, cli.ts) once `bun cli.ts --help` runs on this box, else (None, why). What the box has (a runtime, the
    package's files) is never the scaler's verdict, so it is never an ERROR."""
    try:
        bun = g.find_tool("bun")
        if not bun:
            return None, f"no bun on PATH or in {', '.join(g.tool_dirs())}"
        cli = g.find_in_repo(CLI_REL)
        if cli is None:
            return None, f"no {CLI_REL} beside {g.REPO} or under GIGA_REPO/PT_REPO"
        cli = str(cli)
        h = subprocess.run([bun, cli, "--help"], capture_output=True, text=True, timeout=60, cwd=os.path.dirname(cli))
    except (OSError, ValueError, subprocess.SubprocessError) as e:
        return None, f"the scaler cannot start on this box: {type(e).__name__}: {e}"
    if h.returncode != 0 or "platinum-buildkite-scaler" not in h.stdout:
        tail = " | ".join((h.stderr + h.stdout).strip().splitlines()[-2:])[:200]
        return None, f"`{bun} {cli} --help` exit {h.returncode}: {tail}"
    return (bun, cli), ""


@check("ci_buildkite.cache_paths_match_api", "meta", kind="correctness", cost="light")
def cache_paths_match_api(ctx):
    """The Buildkite scaler refuses at startup every cache path the live API would refuse as a guest
    mount, so no runner create fails on a cache path; and the paths its shipped example config uses
    are accepted by both. Where the scaler cannot run on this box, the live API is held to the same
    table of refused and accepted paths over HTTP alone. Creates nothing."""
    run, why = scaler(ctx)
    examples = example_paths()
    if run and not examples:
        raise Fail(f"{EXAMPLE_REL} sets no PT_BK_CACHES")
    if not run:
        ctx.note(f"scaler half not run ({why}): the live API is held to the REFUSED/ACCEPTED table over HTTP")
    errs, refused = [], 0
    for path in PATHS + [p for p in examples if p not in PATHS]:
        api = api_verdict(ctx, path)
        refused += api == "refused"
        want = "refused" if path in REFUSED else "accepted" if path in ACCEPTED or path in examples else None
        if want and api != want:
            errs.append(f"{path}: the API says {api}, the scaler's rule (and this table) says {want}")
        if not run:
            continue
        mine, why_mine = scaler_verdict(*run, ctx, path)
        if api == "refused" and mine != "refused":
            errs.append(f"{path}: the API refuses it as a mount path, the scaler starts with it")
        if path in examples and mine != "accepted":
            errs.append(f"{path} (examples/scaler.env.example): API {api}, scaler {mine} {why_mine}".rstrip())
    if errs:
        raise Fail("; ".join(errs))
    ctx.metric("ci_buildkite_paths_checked", len(PATHS) + len([p for p in examples if p not in PATHS]))
    ctx.metric("ci_buildkite_paths_refused_by_api", refused)
    ctx.metric("ci_buildkite_scaler_half_ran", 1 if run else 0)
