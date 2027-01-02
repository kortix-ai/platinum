"""On a host that builds in VMs (host-agent build_vm_room.go) a template's build runs in a VM of its own.

Such a VM has the disk its template is written to, and a step of the build sees that disk's name. No host and no sandbox
has a disk of that name. A target where no host builds in VMs has nothing to check, and this Skips saying so.
"""
import re
import secrets

from checks_apps import _folder
from checks_apps_railpack import need_hosts
from checks_deep_template import create_bare, drop_template, wait_template
from core import Fail, check

BUILD_S = 900
OUT_DISK = "pt-build-out"
SAID = re.compile(r"^build-vm-fixture: disks (.*)$", re.M)
STEP = "RUN echo \"build-vm-fixture: disks $(for s in /sys/block/vd*/serial; do echo $(cat $s); done | tr '\\n' ' ')\"\n"


def _build(ctx, name, files):
    code, b, _ = ctx.req("POST", "/v1/templates/from-build", {
        "name": name, "context_s3_key": _folder(ctx, files)["context_s3_key"], "dockerfile": "Dockerfile"})
    if code not in (200, 201, 202) or not (b or {}).get("id"):
        raise Fail(f"from-build -> HTTP {code}: {str(b)[:200]}")
    return b["id"]


def _ended(ctx, template):
    """The state the build ended in, and its log."""
    state = wait_template(ctx, template, BUILD_S)
    return state, str((ctx.req("GET", f"/v1/templates/{template}")[1] or {}).get("buildLogs"))


def _in_a_vm(log):
    return any(OUT_DISK in said.split() for said in SAID.findall(log))


@check("template.build_in_vm", "template", kind="correctness", cost="light", serial=True)
def build_in_vm(ctx):
    """A Dockerfile's build runs in a VM of its own, and a sandbox of its template has what the build made. A build with
    a step that fails ends failed, with what the step said in its log."""
    need_hosts(ctx, "vmBuildV", "build_vm", "builds in VMs")
    mark, built = secrets.token_hex(8), []
    try:
        built.append(_build(ctx, f"giga-buildvm-{mark}", {
            "Dockerfile": f"FROM debian:12-slim\nCOPY mark /srv/mark\n{STEP}RUN tr a-f A-F < /srv/mark > /srv/made\n", "mark": mark}))
        state, log = _ended(ctx, built[0])
        if state != "ready":
            raise Fail(f"the build ended {state}: {log[-400:]!r}")
        ctx.metric("built_in_vm", int(_in_a_vm(log)))
        if not _in_a_vm(log):
            raise Fail(f"no step of the build saw the disk {OUT_DISK} of a build VM: {SAID.findall(log)}")
        got = ctx.exec(create_bare(ctx, built[0])[0], "cat /srv/mark /srv/made")[0].strip()
        if got != mark + mark.upper():
            raise Fail(f"a sandbox of the template has {got!r}, the build made {mark + mark.upper()!r}")

        built.append(_build(ctx, f"giga-buildvm-{mark}-fails", {
            "Dockerfile": f"FROM debian:12-slim\nRUN echo no-{mark} >&2; exit 7\n"}))
        state, log = _ended(ctx, built[1])
        if state != "failed" or not re.search(rf"^no-{mark}$", log, re.M):
            raise Fail(f"a build whose step fails ended {state}, and its log ends {log[-400:]!r}")
    finally:
        for template in built:
            drop_template(ctx, template)
