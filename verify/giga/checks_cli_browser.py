"""pt browser's extension and saved-login commands, run from this revision's source against the live API."""
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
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


def _all(ctx, path, query=""):
    """Every row of a list, or a Fail: a part of it would pass for the whole."""
    rows = []
    while True:
        code, b, _ = ctx.req("GET", f"{path}?limit=200&offset={len(rows)}{query}", timeout=60)
        if code != 200 or (b.get("regions") or {}).get("unavailable"):
            raise Fail(f"the list {path} is not complete: {code} {str(b)[:120]}")
        rows += b["rows"]
        if not b["has_more"]:
            return rows
        if not b["rows"]:
            raise Fail(f"the list {path} is not complete: it says there is more after {len(rows)}, and gives none")


def _delete(ctx, find, known=()):
    """Deletes what find() lists and the paths in `known`, and fails when something may be left."""
    paths, left = list(known), []
    try:
        paths += find()
    except Exception as e:  # noqa: BLE001 — what is known is still deleted
        left.append(str(e) or type(e).__name__)
    for path in dict.fromkeys(paths):
        try:
            code = ctx.req("DELETE", path, timeout=120)[0]
        except Exception as e:  # noqa: BLE001 — the next one is still deleted
            code = type(e).__name__
        if code not in (200, 202, 204, 404):
            left.append(f"{path} -> {code}")
    if left:
        raise Fail(f"not cleaned up: {'; '.join(left)}")


@contextmanager
def _extension(ctx, cli):
    """An extension pt uploaded: its id and name. It is deleted after, found by its name and digest, which no other
    has, so also when the answer to its upload was lost."""
    name = f"giga-cli-{os.urandom(8).hex()}"
    data = _zip({"manifest_version": 3, "name": "giga-cli-probe", "version": "1.0.0", "description": name, "permissions": ["storage"]})
    digest = hashlib.sha256(data).hexdigest()
    try:
        with tempfile.TemporaryDirectory(prefix="giga-ext-") as tmp:
            f = Path(tmp) / "probe.zip"
            f.write_bytes(data)
            eid = _json(ctx, cli, "extension", "upload", str(f), "--name", name)["id"]
        yield eid, name
    finally:
        _delete(ctx, lambda: [f"/v1/browsers/extensions/{r['id']}" for r in _all(ctx, "/v1/browsers/extensions")
                              if (r["name"], r["sha256"]) == (name, digest)])


@check("browsers.cli_extension", "browsers", kind="correctness", cost="light", serial=True)
def cli_extension(ctx):
    """pt browser extension uploads, lists, shows and deletes an extension, and a mistyped line deletes nothing."""
    with _cli() as cli, browsers_on(ctx, template=False), _extension(ctx, cli) as (eid, name):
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
        name, cid, lost = f["name"], None, False
        try:
            try:
                made = _json(ctx, cli, "credential", "create", name, "--origin", SITE, "--username", f["username"], "--totp",
                             stdin=f"{f['password']}\n{f['totp_secret']}")
            except subprocess.TimeoutExpired:
                lost = True   # it may have been made: only then is it looked for by its random name
                raise
            cid = made["id"]
            read = _json(ctx, cli, "credential", "get", name)
            changed = _json(ctx, cli, "credential", "update", cid, "--clear-totp", "--clear-username")
            rows = _json(ctx, cli, "credential", "list", "--limit", "200")["rows"]
            if any(v in json.dumps([made, read, changed, rows]) for v in _values(f)):
                raise Fail("pt browser credential printed a saved value")
            if (read.get("has_totp"), changed.get("has_totp")) != (True, False) or cid not in [r["id"] for r in rows]:
                raise Fail(f"has_totp read {read.get('has_totp')} then {changed.get('has_totp')} after --clear-totp, or the list has no {cid}")
            _json(ctx, cli, "credential", "rm", cid, "--yes")
            if ctx.req("GET", f"/v1/browsers/credentials/{cid}", retry_503=False)[0] != 404:
                raise Fail(f"{cid} is still there after rm")
            ctx.metric("cli_credential_commands_worked", 5)
        finally:
            _delete(ctx, lambda: [f"/v1/browsers/credentials/{r['id']}" for r in _all(ctx, "/v1/browsers/credentials") if r["name"] == name] if lost else [],
                    [f"/v1/browsers/credentials/{cid}"] if cid else [])


# The platform deletes each browser made here at 10 minutes, whatever becomes of this check. That clock only counts a
# running browser, so none may pause for being idle: a paused one is kept.
_SHORT = ("--max-duration", "10", "--on-expire", "delete", "--idle-timeout", "0")


@check("browsers.cli_create_extension", "browsers", kind="correctness", cost="heavy", serial=True)
def cli_create_extension(ctx):
    """pt browser create --extension starts a browser with the extension, and starts none when a flag is mistyped."""
    tag, known = os.urandom(16).hex(), []

    def tagged():
        """The browsers of this run, by a tag no other browser has."""
        return [r["id"] for r in _all(ctx, "/v1/browsers", f"&metadata[giga_cli]={tag}") if (r.get("metadata") or {}).get("giga_cli") == tag]

    with _cli() as cli, browsers_on(ctx), _extension(ctx, cli) as (eid, name):
        def create(*args):
            ctx.reserve()
            code, out, err = _pt(ctx, cli, "create", "--name", name, "--metadata", f"giga_cli={tag}", *_SHORT, *args, "-o", "json")
            made = json.loads(out) if not code else {}
            known.extend([made["id"]] if made else [])
            return code, made, err

        try:
            code, _, err = create("--extention", eid)
            started = len(set(known + tagged()))
            ctx.metric("cli_browsers_started_by_a_mistyped_line", started)
            if not code or started or "unknown flag --extention" not in err:
                raise Fail(f"create with an unknown flag exited {code} and started {started} browser(s): {err[:200]}")
            code, made, err = create("--extension", eid)
            if code:
                raise Fail(f"create --extension exited {code}: {err[:200]}")
            ctx.adopt(made["sandbox_id"])
            if [e["id"] for e in made.get("extensions") or []] != [eid]:
                raise Fail(f"the browser's extensions read {made.get('extensions')}, wanted {eid}")
            ctx.metric("cli_browser_extensions_loaded", 1)
        finally:
            _delete(ctx, lambda: [f"/v1/browsers/{i}" for i in tagged()], [f"/v1/browsers/{i}" for i in known])
