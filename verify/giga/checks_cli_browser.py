"""pt browser's extension and saved-login commands, run from this revision's source against the live API."""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

from checks_browser_extensions import _zip
from checks_browsers import browsers_on
from checks_browsers_credentials import SITE, _fake, _values
from checks_cli_volume_labels import _cli
from core import Fail, Skip, check


def _pt(ctx, cli, *args, stdin=""):
    """pt browser ARGS: its exit code, stdout and stderr."""
    bun = shutil.which("bun")
    if not bun:
        raise Skip("requires Bun")
    env = dict(os.environ, PLATINUM_API_KEY=ctx.t.key, PLATINUM_API_URL=ctx.t.api, NO_COLOR="1")
    p = subprocess.run([bun, str(cli / "src/main.ts"), "browser", *args], cwd=cli, env=env, input=stdin,
                       capture_output=True, text=True, timeout=300)
    return p.returncode, p.stdout, p.stderr


def _json(ctx, cli, *args, stdin=""):
    code, out, err = _pt(ctx, cli, *args, "-o", "json", stdin=stdin)
    if code:
        raise Fail(f"pt browser {' '.join(args[:2])} exited {code}: {err[:200]}")
    return json.loads(out)


def _uploaded(ctx, cli, name):
    with tempfile.TemporaryDirectory(prefix="giga-ext-") as tmp:
        f = Path(tmp) / "probe.zip"
        f.write_bytes(_zip({"manifest_version": 3, "name": "giga-cli-probe", "version": "1.0.0", "permissions": ["storage"]}))
        return _json(ctx, cli, "extension", "upload", str(f), "--name", name)["id"]


@check("browsers.cli_extension", "browsers", kind="correctness", cost="light", serial=True)
def cli_extension(ctx):
    """pt browser extension uploads, lists, shows and deletes an extension, and a mistyped line deletes nothing."""
    with _cli() as cli, browsers_on(ctx, template=False):
        name = f"giga-cli-{os.urandom(4).hex()}"
        eid = _uploaded(ctx, cli, name)
        try:
            if eid not in [r["id"] for r in _json(ctx, cli, "extension", "list", "--limit", "200")["rows"]]:
                raise Fail(f"the list has no {eid} after its upload")
            code, _, err = _pt(ctx, cli, "extension", "rm", eid, "--yes", "--forse")
            if not code or "unknown flag --forse" not in err:
                raise Fail(f"rm with an unknown flag exited {code}: {err[:200]}")
            if _json(ctx, cli, "extension", "get", eid).get("name") != name:
                raise Fail(f"get does not show the name {name}")
            _json(ctx, cli, "extension", "rm", eid, "--yes")
            if ctx.req("GET", f"/v1/browsers/extensions/{eid}")[0] != 404:
                raise Fail(f"{eid} is still there after rm")
            ctx.metric("cli_extension_commands_worked", 4)
        finally:
            ctx.req("DELETE", f"/v1/browsers/extensions/{eid}", timeout=60)


@check("browsers.cli_credential_typed_secret", "browsers", kind="correctness", cost="light")
def cli_credential_typed_secret(ctx):
    """pt browser credential refuses a password or TOTP secret typed on the command line, and does not repeat it."""
    f, refused = _fake(), 0
    with _cli() as cli:
        for args in (("create", f["name"], "--origin", SITE, f"--password={f['password']}"),
                     ("create", f["name"], "--origin", SITE, "--totp", f["totp_secret"]),
                     ("update", f["name"], "--password", f["password"])):
            code, out, err = _pt(ctx, cli, "credential", *args, "--debug", stdin="unused")
            if not code or "never typed on the command line" not in err:
                raise Fail(f"credential {args[0]} with a typed secret exited {code}")
            if any(v in out + err for v in _values(f)):
                raise Fail(f"credential {args[0]} printed the typed secret")
            refused += 1
    ctx.metric("cli_typed_secret_lines_refused", refused)


@check("browsers.cli_credential", "browsers", kind="correctness", cost="light", serial=True)
def cli_credential(ctx):
    """pt browser credential saves a login from a pipe, shows it without its values, changes and deletes it."""
    with _cli() as cli, browsers_on(ctx, template=False):
        f = _fake()
        code, b, _ = ctx.req("GET", "/v1/browsers/credentials?limit=1", retry_503=False)
        if code == 404 and isinstance(b, dict) and b.get("code") == "credentials_not_enabled":
            raise Skip("saved logins are not enabled for this target's organization (limits.org_overrides[org].credentials)")
        name, cid = f["name"], None
        try:
            made = _json(ctx, cli, "credential", "create", name, "--origin", SITE, "--username", f["username"], "--totp",
                         stdin=f"{f['password']}\n{f['totp_secret']}")
            cid = made["id"]
            read = _json(ctx, cli, "credential", "get", name)
            changed = _json(ctx, cli, "credential", "update", name, "--clear-totp", "--clear-username")
            rows = _json(ctx, cli, "credential", "list", "--limit", "200")["rows"]
            if any(v in json.dumps([made, read, changed, rows]) for v in _values(f)):
                raise Fail("pt browser credential printed a saved value")
            if (read.get("has_totp"), changed.get("has_totp")) != (True, False) or cid not in [r["id"] for r in rows]:
                raise Fail(f"has_totp read {read.get('has_totp')} then {changed.get('has_totp')} after --clear-totp, or the list has no {cid}")
            _json(ctx, cli, "credential", "rm", name, "--yes")
            if ctx.req("GET", f"/v1/browsers/credentials/{cid}", retry_503=False)[0] != 404:
                raise Fail(f"{cid} is still there after rm")
            ctx.metric("cli_credential_commands_worked", 5)
        finally:
            if cid:
                ctx.req("DELETE", f"/v1/browsers/credentials/{cid}", retry_503=False)


# Each browser made here is deleted at 10 minutes by the platform, whatever becomes of this check.
_SHORT = ("--max-duration", "10", "--on-expire", "delete", "--idle-timeout", "5")


def _delete_all(ctx, name, bids, eid):
    """Every browser this check made, by the ids its creates printed and by its name (an answer can be lost), and the extension."""
    left = []

    def gone(path):
        try:
            code = ctx.req("DELETE", path, timeout=120)[0]
        except Exception as e:  # noqa: BLE001 — the next one is still deleted
            code = type(e).__name__
        if code not in (200, 202, 204, 404):
            left.append(f"{path} -> {code}")

    try:
        code, b, _ = ctx.req("GET", "/v1/browsers?limit=200", timeout=60)
        bids = bids + [r["id"] for r in b["rows"] if r.get("name") == name]
    except Exception as e:  # noqa: BLE001
        left.append(f"the list of browsers: {type(e).__name__}")
    for bid in dict.fromkeys(bids):
        gone(f"/v1/browsers/{bid}")
    gone(f"/v1/browsers/extensions/{eid}")
    if left:
        raise Fail(f"not cleaned up: {'; '.join(left)}")


@check("browsers.cli_create_extension", "browsers", kind="correctness", cost="heavy", serial=True)
def cli_create_extension(ctx):
    """pt browser create --extension starts a browser with the extension, and starts none when a flag is mistyped."""
    with _cli() as cli, browsers_on(ctx):
        name, bids = f"giga-cli-{os.urandom(4).hex()}", []
        eid = _uploaded(ctx, cli, name)

        def create(*args):
            ctx.reserve()
            code, out, err = _pt(ctx, cli, "create", "--name", name, *_SHORT, *args, "-o", "json")
            bids.extend(re.findall(r"brw_[0-9A-Za-z]+", out))
            return code, out, err

        try:
            code, out, err = create("--extention", eid)
            ctx.metric("cli_browsers_started_by_a_mistyped_line", len(set(bids)))
            if not code or bids or "unknown flag --extention" not in err:
                raise Fail(f"create with an unknown flag exited {code} and started {len(set(bids))} browser(s): {err[:200]}")
            code, out, err = create("--extension", eid)
            if code:
                raise Fail(f"create --extension exited {code}: {err[:200]}")
            made = json.loads(out)
            ctx.adopt(made["sandbox_id"])
            if [e["id"] for e in made.get("extensions") or []] != [eid]:
                raise Fail(f"the browser's extensions read {made.get('extensions')}, wanted {eid}")
            ctx.metric("cli_browser_extensions_loaded", 1)
        finally:
            _delete_all(ctx, name, bids, eid)
