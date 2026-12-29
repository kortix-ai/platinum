"""`pt key create --scope app:<name>`: a key for one app from the command line."""
import os
import shutil
import subprocess

from checks_apps import _name, apps_on
from checks_cli_volume_labels import _cli
from core import Fail, Skip, check


@check("apps.cli_key_for_one_app", "lifecycle", kind="correctness", cost="light", serial=True)
def cli_key_for_one_app(ctx):
    """pt key create --scope app:<name> prints a key and what it can do beyond its name; with it pt app ls shows that app alone, and pt whoami names the key, no person."""
    bun = shutil.which("bun")
    if not bun:
        raise Skip("requires Bun")

    def pt(cli, key, *args):
        p = subprocess.run([bun, "src/main.ts", *args], cwd=cli, capture_output=True, text=True, timeout=60,
                           env=dict(os.environ, PLATINUM_API_KEY=key, PLATINUM_API_URL=ctx.t.api, NO_COLOR="1"))
        return p.returncode, p.stdout, p.stderr
    name = f"giga-tmp-cli-{ctx.run_id}"[:120]
    with _cli() as cli, apps_on(ctx) as apps:
        mine, other = (apps.call("POST", "", {"slug": _name(ctx), "port": 80}) for _ in range(2))
        apps.made += [mine["id"], other["id"]]
        try:
            code, out, err = pt(cli, ctx.t.key, "key", "create", "--name", name, "--scope", f"app:{mine['slug']}", "-o", "table")
            token = out.strip()
            if code or not token.startswith("pt_"):
                raise Fail(f"pt key create exited {code}: {err[-300:]}")
            if "secret ones too" not in err or "number of VMs" not in err:
                raise Fail(f"pt key create does not say what the key can do: {err[-300:]}")
            code, out, err = pt(cli, token, "app", "ls")
            if code or mine["slug"] not in out or other["slug"] in out:
                raise Fail(f"pt app ls with the key exited {code} and shows {out[-300:]!r} {err[-200:]!r}")
            code, out, err = pt(cli, token, "whoami")
            ctx.metric("apps_cli_key_named_as_one", int("an API key" in out + err))
            if code or "an API key" not in out + err:
                raise Fail(f"pt whoami with the key exited {code} and says {out[-300:]!r} {err[-200:]!r}")
        finally:
            code, keys, _ = ctx.req("GET", "/v1/auth/api-keys", retry_503=False)
            for k in keys if code == 200 else []:
                if k.get("name") == name and not k.get("revokedAt"):
                    ctx.req("DELETE", f"/v1/auth/api-keys/{k['id']}", retry_503=False)
