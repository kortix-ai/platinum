"""A bootstrap token minted with gpu: true prepares the host's GPUs (apps/api/src/api/cluster.ts, the served /install.sh,
infra/scripts/prep-gpu-vfio.sh, infra/gpu-scrub).

The check mints short-lived tokens with the operator key (meta.admin_key_file) and reads what an operator would paste:
gpu: true ends the install command with --gpu, a token without it carries none, and a region or zone that is an option
or shell syntax is refused, so --gpu has one way in. The installer the token downloads runs the GPU prep and
builds the image that clears GPU memory between tenants, without which the host would offer no GPU. No host is installed; every token is revoked, pass or fail. The installer embeds secrets, so no failure quotes it.
"""
from __future__ import annotations

import os
import shlex
import urllib.error
import urllib.request

from core import Fail, Skip, check

TOKENS = "/v1/admin/hosts/bootstrap-tokens"
PREP = "bash infra/scripts/prep-gpu-vfio.sh"
SCRUB = "bash infra/gpu-scrub/build-image.sh"
REFUSED = ({"region": "eu-west", "zone": "--gpu"}, {"region": "--gpu"}, {"region": "eu-west", "zone": "zone-2; reboot"},
           {"region": "eu-west $(id)"}, {"region": "EU-West"})


def installer_args(cmd):
    """The words the installer receives, split as a shell splits the pasted command."""
    words = shlex.split(cmd)
    return words[words.index("--") + 1:]


def _installer(ctx, token):
    r = urllib.request.Request(ctx.t.api + "/install.sh", headers={"Authorization": f"Bearer {token}", "User-Agent": "platinum-giga"})
    try:
        with urllib.request.urlopen(r, timeout=60) as resp:
            return resp.status, resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, ""


@check("hosts.gpu_install_command", "hosts", kind="correctness", cost="light")
def gpu_install_command(ctx):
    """gpu: true puts --gpu in the install command and the served installer runs the GPU prep for it; nothing else can."""
    p = ctx.t.meta.get("admin_key_file")
    if not p or not os.path.exists(os.path.expanduser(p)):
        raise Skip("needs the operator key (meta.admin_key_file) to mint a bootstrap token")
    with open(os.path.expanduser(p)) as f:
        auth = {"Authorization": f"Bearer {f.read().strip()}"}
    minted, problems = [], []

    def mint(body):
        code, b, _ = ctx.req("POST", TOKENS, {"label": "giga gpu_install_command", "ttl_seconds": 300, **body}, headers=auth)
        if isinstance(b, dict) and b.get("id"):
            minted.append(b["id"])
        return code, b if isinstance(b, dict) else {}

    try:
        code, with_gpu = mint({"region": "eu-west", "zone": "zone-2", "gpu": True})
        code2, plain = mint({"region": "eu-west", "zone": "zone-2"})
        if code != 201 or code2 != 201:
            raise Fail(f"POST {TOKENS} -> {code} with gpu, {code2} without")
        got = installer_args(with_gpu["install_command"])[2:]
        ctx.metric("gpu_tokens_with_gpu_option", int(got[-1:] == ["--gpu"]))
        if got != ["eu-west", "zone-2", "--gpu"]:
            problems.append(f"gpu: true gave the installer {got}, wanted region, zone and --gpu")
        got = installer_args(plain["install_command"])[2:]
        if got != ["eu-west", "zone-2"]:
            problems.append(f"without gpu the installer gets {got}, wanted region and zone only")
        accepted = [body for body in REFUSED if mint(body)[0] != 400]
        ctx.metric("unsafe_region_or_zone_accepted", len(accepted))
        if accepted:
            problems.append(f"{len(accepted)} of {len(REFUSED)} region or zone values that are an option or shell syntax were accepted")
        code, script = _installer(ctx, with_gpu["token_returned_once"])
        ctx.metric("installer_runs_gpu_prep", int(PREP in script))
        ctx.metric("installer_builds_gpu_scrub_image", int(SCRUB in script))
        if code != 200:
            problems.append(f"GET /install.sh -> {code}")
        elif PREP not in script or '= --gpu ]' not in script:
            problems.append("the served installer does not run the GPU prep for --gpu")
        elif SCRUB not in script:
            problems.append("the served installer does not build the GPU scrub image: its host would quarantine every GPU")
    finally:
        with ctx.cleanup_phase():
            left = [t for t in minted if ctx.req("DELETE", f"{TOKENS}/{t}", headers=auth)[0] not in (200, 204, 404)]
    if left:
        problems.append(f"{len(left)} bootstrap token(s) could not be revoked (they expire in 5 minutes)")
    if problems:
        raise Fail("; ".join(problems))
