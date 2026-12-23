"""pt org, run from this revision's source against the live API."""
import json
import os
import shutil
import subprocess

from checks_cli_volume_labels import _cli
from core import Fail, Skip, check


def _pt(ctx, cli, *args):
    bun = shutil.which("bun")
    if not bun:
        raise Skip("requires Bun")
    env = dict(os.environ, PLATINUM_API_KEY=ctx.t.key, PLATINUM_API_URL=ctx.t.api, NO_COLOR="1")
    return subprocess.run([bun, str(cli / "src/main.ts"), "org", *args], cwd=cli, env=env,
                          stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=60)


def _json(ctx, cli, *args):
    p = _pt(ctx, cli, *args, "-o", "json")
    if p.returncode:
        raise Fail(f"pt org {args[0]} exited {p.returncode}: {p.stderr[:160]}")
    return json.loads(p.stdout)


@check("auth.cli_org_reads", "auth", kind="correctness", cost="light", needs=("user_token",))
def cli_org_reads(ctx):
    """pt org current and pt org list agree with the API on the key's organization, and a mistyped line is refused. Read-only."""
    code, me, _ = ctx.req("GET", "/v1/auth/me")
    if code != 200:
        raise Fail(f"GET /v1/auth/me -> {code}")
    with _cli() as cli:
        now = _json(ctx, cli, "current")
        if (now["id"], now["role"]) != (me["orgId"], me.get("orgRole")):
            raise Fail(f"pt org current shows {now['id']} as {now['role']}, the API says {me['orgId']} as {me.get('orgRole')}")
        mine = [o for o in _json(ctx, cli, "list") if o["id"] == me["orgId"]]
        if len(mine) != 1 or mine[0]["my_role"] != now["role"]:
            raise Fail(f"pt org list has {len(mine)} rows for {me['orgId']}")
        for args, says in ((("current", "--profiel", "test"), "unknown flag --profiel"), (("current", "oops"), "too many words")):
            p = _pt(ctx, cli, *args)
            if p.returncode != 1 or says not in p.stderr or p.stdout:
                raise Fail(f"pt org {' '.join(args)} exited {p.returncode}: {p.stderr[:160]}")
    ctx.metric("cli_org_reads_worked", 2)


@check("auth.cli_org_rename", "auth", kind="correctness", cost="destructive", needs=("user_token",))
def cli_org_rename(ctx):
    """pt org rename renames the key's organization and says which, and a mistyped line renames nothing. The old name is put back."""
    with _cli() as cli:
        was, new = _json(ctx, cli, "current"), f"giga-rename-{os.urandom(4).hex()}"
        try:
            p = _pt(ctx, cli, "rename", new, "-dry-run")
            if p.returncode != 1 or _json(ctx, cli, "current") != was:
                raise Fail(f"a mistyped rename exited {p.returncode}: {p.stderr[:160]}")
            p = _pt(ctx, cli, "rename", new)
            if p.returncode or f'"{was["name"]}" to "{new}" ({was["id"]})' not in p.stderr:
                raise Fail(f"pt org rename exited {p.returncode}: {p.stderr[:160]}")
            if _json(ctx, cli, "current") != {**was, "name": new}:
                raise Fail("the new name is not read back, or something else changed")
            ctx.metric("cli_org_renames", 1)
        finally:
            if _json(ctx, cli, "current")["name"] != was["name"]:
                _pt(ctx, cli, "rename", was["name"])
