"""pt org, run from this revision's source against the live API."""
import json
import os
import shutil
import subprocess

from checks_cli_volume_labels import _cli
from checks_deep_account import mutating
from checks_org_rename import own_org
from core import Fail, Skip, check


def _pt(ctx, cli, *args, key=None):
    bun = shutil.which("bun")
    if not bun:
        raise Skip("requires Bun")
    env = dict(os.environ, PLATINUM_API_KEY=key or ctx.t.key, PLATINUM_API_URL=ctx.t.api, NO_COLOR="1")
    return subprocess.run([bun, str(cli / "src/main.ts"), "org", *args], cwd=cli, env=env,
                          stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=60)


def _json(ctx, cli, *args, key=None):
    p = _pt(ctx, cli, *args, "-o", "json", key=key)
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


@check("auth.cli_org_rename", "auth", kind="correctness", cost="destructive")
def cli_org_rename(ctx):
    """pt org rename renames the key's organization and says which, also to a name that starts with a dash, and a mistyped
    line renames nothing. On an organization made for the run."""
    with own_org(ctx) as key, _cli() as cli:
        was, new = _json(ctx, cli, "current", key=key), f"giga-rename-{os.urandom(4).hex()}"
        p = _pt(ctx, cli, "rename", new, "-dry-run", key=key)
        if p.returncode != 1 or _json(ctx, cli, "current", key=key) != was:
            raise Fail(f"a mistyped rename exited {p.returncode}: {p.stderr[:160]}")
        for old, name, words in ((was["name"], new, (new,)), (new, f"-{new}", ("--", f"-{new}"))):
            p = _pt(ctx, cli, "rename", *words, key=key)
            if p.returncode or f'"{old}" to "{name}" ({was["id"]})' not in p.stderr:
                raise Fail(f"pt org rename {' '.join(words)} exited {p.returncode}: {p.stderr[:160]}")
            if _json(ctx, cli, "current", key=key) != {**was, "name": name}:
                raise Fail("the new name is not read back, or something else changed")
    ctx.metric("cli_org_renames", 2)


@check("auth.cli_org_rename_answers", "auth", kind="correctness", cost="light", needs=("user_token",))
def cli_org_rename_answers(ctx):
    """pt org rename reaches the API with the run's own key and shows its refusal of a blank name, which renames nothing. It
    runs where no organization can be made for auth.cli_org_rename."""
    mutating(ctx)
    with _cli() as cli:
        p = _pt(ctx, cli, "rename", " ")
    if p.returncode != 1 or "(400)" not in p.stderr:
        raise Fail(f"pt org rename with a blank name exited {p.returncode}: {p.stderr[:160]}")
    ctx.metric("cli_org_rename_answered", 1)
