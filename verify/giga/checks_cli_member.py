"""pt member, against the organization of the target's own key. Nothing here changes who is in it."""
from contextlib import contextmanager
import json
import os
import shutil
import subprocess

from checks_cli_volume_labels import _cli
from checks_deep_account import call, expect
from core import Fail, Skip, check


@contextmanager
def _pt(ctx):
    """run(*args) -> the finished `pt member …`, from this revision's CLI."""
    bun = shutil.which("bun")
    if not bun:
        raise Skip("requires Bun")
    env = dict(os.environ, PLATINUM_API_KEY=ctx.t.key, PLATINUM_API_URL=ctx.t.api, PLATINUM_OUTPUT="table", NO_COLOR="1")
    with _cli() as cli:
        def run(*args, code=0):
            p = subprocess.run([bun, "src/main.ts", "member", *args], cwd=cli, env=env, stdin=subprocess.DEVNULL,
                               capture_output=True, text=True, timeout=60)
            if p.returncode != code:
                raise Fail(f"pt member {args[0]} exited {p.returncode}, not {code}: {p.stderr[:200]}")
            return p
        yield run


@check("cli.member_list", "auth", kind="correctness", cost="light")
def member_list(ctx):
    """pt member list shows every member the API has, and pt member invites list never an invitation's id."""
    code, members, _ = call(ctx, "GET", "/v1/auth/orgs/members")
    expect(code, members, 200, "GET /v1/auth/orgs/members")
    code, invites, _ = call(ctx, "GET", "/v1/auth/orgs/invites")
    expect(code, invites, (200, 403), "GET /v1/auth/orgs/invites")
    with _pt(ctx) as pt:
        if json.loads(pt("list", "-o", "json").stdout) != members:
            raise Fail("pt member list -o json is not what the API answered")
        lines = pt("list").stdout.splitlines()[1:]
        shown = sum(any(m["userId"] in line and m["role"] in line for line in lines) for m in members)
        if shown != len(members) or len(lines) != len(members):
            raise Fail(f"pt member list has {len(lines)} rows, {shown} of the {len(members)} members")
        if code == 403:   # the key's user is neither owner nor admin
            pt("invites", "list", code=1)
        else:
            for fmt in ("table", "json", "yaml"):
                out = pt("invites", "list", "-o", fmt).stdout
                if any(i["id"] in out for i in invites):
                    raise Fail(f"pt member invites list -o {fmt} shows an invitation's id, the code that accepts it")
            if len(json.loads(pt("invites", "list", "-o", "json").stdout)) != len(invites):
                raise Fail("pt member invites list -o json lacks an invitation")
        pt("list", "--al", code=1)
    ctx.metric("cli_members_listed", shown)
