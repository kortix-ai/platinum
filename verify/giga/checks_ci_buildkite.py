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

Needs bun on PATH (the package's TypeScript runs as is under bun); skipped without it.
"""
import os
import re
import shutil
import subprocess

from core import Fail, Skip, check

HERE = os.path.dirname(os.path.abspath(__file__))
PKG = os.path.normpath(os.path.join(HERE, "..", "..", "packages", "ci-buildkite"))
CLI = os.path.join(PKG, "src", "cli.ts")
EXAMPLE = os.path.join(PKG, "examples", "scaler.env.example")

# Paths the API refuses (protected system directories, traversal, empty segments, a trailing slash)
# and paths it accepts. The first three are the ones the package's own docs used to ship.
PATHS = [
    "/var/cache/deps", "/var/lib/docker", "/var/lib/buildkite-git-mirrors", "/root/.cache",
    "/usr/local/cache", "/etc/ci-cache", "/run/cache", "/cache/../var/deps", "/cache/./deps",
    "/cache//deps", "/cache/deps/",
    "/cache/deps", "/cache/docker", "/ci-cache/git-mirrors", "/workspace/.cache",
]


def example_paths():
    try:
        text = open(EXAMPLE).read()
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


def scaler_verdict(bun, ctx, path):
    """'refused' or 'accepted' by the scaler's startup check, with the reason."""
    env = {k: v for k, v in os.environ.items() if not k.startswith(("PT_BK_", "BUILDKITE_", "PLATINUM_"))}
    argv = [bun, CLI, "--once", "--platinum-url", ctx.t.api, "--platinum-key", ctx.t.key,
            "--agent-token", "giga-not-a-token", "--agent-endpoint", "http://127.0.0.1:9/v3",
            "--queue", "giga", "--cache", f"giga-{{queue}}:{path}"]
    p = subprocess.run(argv, env=env, capture_output=True, text=True, timeout=120)
    out = p.stderr + p.stdout
    if "started runners" in out or re.search(r"launched=[1-9]", out):
        raise Fail(f"{path}: the scaler started a runner with an unreachable Buildkite endpoint")
    if p.returncode == 2 and "--cache" in out:
        return "refused", out.strip().splitlines()[0][:200]
    if p.returncode == 0 and "scaler started" in out:
        return "accepted", ""
    tail = " | ".join(out.strip().splitlines()[-2:])[:300]
    raise Fail(f"{path}: scaler exit {p.returncode}: {tail}")


@check("ci_buildkite.cache_paths_match_api", "meta", kind="correctness", cost="light")
def cache_paths_match_api(ctx):
    """The Buildkite scaler refuses at startup every cache path the live API would refuse as a guest
    mount, so no runner create fails on a cache path; and the paths its shipped example config uses
    are accepted by both. Creates nothing."""
    bun = shutil.which("bun")
    if not bun:
        raise Skip("no bun on PATH (the scaler runs from packages/ci-buildkite/src under bun)")
    if not os.path.isfile(CLI):
        raise Skip(f"no {CLI} in this checkout")
    examples = example_paths()
    if not examples:
        raise Fail(f"{EXAMPLE} sets no PT_BK_CACHES")
    errs, refused = [], 0
    for path in PATHS + [p for p in examples if p not in PATHS]:
        api = api_verdict(ctx, path)
        mine, why = scaler_verdict(bun, ctx, path)
        refused += api == "refused"
        if api == "refused" and mine != "refused":
            errs.append(f"{path}: the API refuses it as a mount path, the scaler starts with it")
        if path in examples and (api != "accepted" or mine != "accepted"):
            errs.append(f"{path} (examples/scaler.env.example): API {api}, scaler {mine} {why}".rstrip())
    if errs:
        raise Fail("; ".join(errs))
    ctx.metric("ci_buildkite_paths_checked", len(PATHS) + len([p for p in examples if p not in PATHS]))
    ctx.metric("ci_buildkite_paths_refused_by_api", refused)
