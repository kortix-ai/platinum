"""A host installed with the control plane's install command can serve Drives (apps/api/src/server.ts, the served /install.sh).

The check mints a short-lived bootstrap token with the operator key (meta.admin_key_file) and reads the installer it
downloads: it puts the Drive client in place by a rename, because the running agent hashes that file, and it warns when
the bundle carries none. The metadata address is written at most once. No host is installed; the token is revoked, pass
or fail. The installer embeds secrets, so no failure quotes it.
"""
from __future__ import annotations

import os
import re

from checks_gpu_install import TOKENS, _installer
from core import Fail, Skip, check

STAGED = "/usr/local/bin/.pt-sharedfs.new"
PLACED = f"mv -f {STAGED} /usr/local/bin/pt-sharedfs"


@check("install.host_serves_drives", "hosts", kind="correctness", cost="light")
def host_serves_drives(ctx):
    """The served installer gives a new host the Drive client, renamed into place, and at most one metadata address."""
    p = ctx.t.meta.get("admin_key_file")
    if not p or not os.path.exists(os.path.expanduser(p)):
        raise Skip("needs the operator key (meta.admin_key_file) to mint a bootstrap token")
    with open(os.path.expanduser(p)) as f:
        auth = {"Authorization": f"Bearer {f.read().strip()}"}
    problems = []
    code, minted, _ = ctx.req("POST", TOKENS, {"label": "giga install.host_serves_drives", "ttl_seconds": 300}, headers=auth)
    if code != 201 or not isinstance(minted, dict) or not minted.get("id"):
        raise Fail(f"POST {TOKENS} -> {code}")
    try:
        code, script = _installer(ctx, minted["token_returned_once"])
        staged, placed = script.find(f'/bin/pt-sharedfs" {STAGED}'), script.find(PLACED)
        addresses = len(re.findall(r"^PT_SHAREDFS_METAD=", script, re.M))
        ctx.metric("installer_places_drive_client", int(0 <= staged < placed))
        ctx.metric("installer_metadata_addresses", addresses)
        if code != 200:
            problems.append(f"GET /install.sh -> {code}")
        else:
            if not 0 <= staged < placed:
                problems.append("the served installer does not put pt-sharedfs in place by a rename: a new host cannot serve Drives")
            if "this host will not serve Drives" not in script:
                problems.append("the served installer does not warn when the bundle has no pt-sharedfs")
            if addresses > 1:
                problems.append(f"the served installer writes PT_SHAREDFS_METAD {addresses} times")
    finally:
        with ctx.cleanup_phase():
            gone = ctx.req("DELETE", f"{TOKENS}/{minted['id']}", headers=auth)[0]
    if gone not in (200, 204, 404):
        problems.append("the bootstrap token could not be revoked (it expires in 5 minutes)")
    if problems:
        raise Fail("; ".join(problems))
