"""Verify the CLI's human table against the same command's JSON output."""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

from checks_deep_volumes import _VOL, Vols
from core import Fail, Skip, check

_LABELS = {"sharedfs": "Drive", "block": "Disk"}
_ROOT = Path(__file__).resolve().parents[2]
# The release gate stages this tree without the CLI: its own mirror has the same revision's sources, and
# the giga SDK directory has their npm dependencies.
_MIRROR = os.environ.get("GIGA_REPO_MIRROR", "/var/lib/release-gate/repo.git")
_DEPS = Path(os.environ.get("GIGA_SDK_DIR", "/opt/giga-sdk")) / "node_modules"
_PACKAGES = ("cli", "mcp", "sdk-ts", "captcha-turnstile")
_PATHS = {"@platinum-dev/sdk": ["../sdk-ts/src/index.ts"], "@platinum-dev/mcp": ["../mcp/src/server.ts"],
          "@platinum-dev/captcha-turnstile/*": ["../captcha-turnstile/src/*"]}


@contextmanager
def _cli():
    """This revision's packages/cli, ready to run from source."""
    here = _ROOT / "packages/cli"
    if (here / "node_modules/citty").exists():
        yield here
        return
    rev = _ROOT.name
    if not re.fullmatch(r"[0-9a-f]{12,40}", rev) or not Path(_MIRROR).exists() or not (_DEPS / "citty").exists():
        raise Skip("no CLI dependencies beside this tree and no staged revision to take the CLI from")
    with tempfile.TemporaryDirectory(prefix="giga-cli-") as tmp:
        tar = subprocess.run(["git", "-C", _MIRROR, "archive", "--format=tar", rev, *(f"packages/{p}" for p in _PACKAGES)],
                             capture_output=True, timeout=60)
        if tar.returncode:
            raise Fail(f"git archive of the CLI at {rev}: {tar.stderr.decode(errors='replace')[:160]}")
        subprocess.run(["tar", "-x", "-C", tmp], input=tar.stdout, check=True, timeout=60)
        packages = Path(tmp) / "packages"
        (packages / "node_modules").symlink_to(_DEPS)
        for p in ("cli", "mcp"):
            (packages / p / "tsconfig.json").write_text(json.dumps({"compilerOptions": {"paths": _PATHS}}))
        yield packages / "cli"


@check("cli.volume_labels", "volume", kind="correctness", cost="light")
def volume_labels(ctx):
    """pt vol list names Drives and Disks by type, even when both sync modes are drive."""
    bun = shutil.which("bun")
    if not bun:
        raise Skip("requires Bun")
    env = dict(os.environ, PLATINUM_API_KEY=ctx.t.key, PLATINUM_API_URL=ctx.t.api, NO_COLOR="1")
    with _cli() as cli, _VOL:
        def run(*args):
            p = subprocess.run([bun, "src/main.ts", "vol", *args], cwd=cli, env=env,
                               capture_output=True, text=True, timeout=60)
            if p.returncode:
                raise Fail(f"pt vol {args[0]} exited {p.returncode}: {p.stderr[:160]}")
            return p.stdout

        help_text = run("create", "--help")
        for kind, label in _LABELS.items():
            if f"{kind} for a {label}" not in help_text:
                raise Fail(f"pt vol create --help lacks the {kind} mapping to {label}")
        vols = Vols(ctx)
        try:
            made = {}
            for kind in _LABELS:
                _, v = vols.make(f"cli-{kind}", type=kind)
                if v.get("type") != kind:
                    raise Skip(f"{kind} volumes are not served on {ctx.t.name}")
                made[v["id"]] = _LABELS[kind]
            rows = {r["id"]: r for r in json.loads(run("list", "--limit", "50", "--output", "json"))}
            lines = [line.split() for line in run("list", "--limit", "50", "--output", "table").splitlines()]
        finally:
            vols.cleanup()
    for vid, label in made.items():
        if vid not in rows or _LABELS.get(rows[vid].get("type")) != label:
            raise Fail(f"pt vol list --output json lacks the {label} just made, or its type")
        if not any(f[1:3] == [vid, label] for f in lines):
            raise Fail(f"pt vol list expected {label} after the id")
    ctx.metric("cli_volume_labels", len(made))
