"""A build that must have a store of its own runs in one (host-agent build_store.go), from a repository and from a folder.

Such a store is a file system of 64 GiB that is made for one build. So a step of the build finds a disk of that size, and
in the store all builds share it finds the host's, which is larger: a host with less gives no store. No request can ask for
one, only the control plane for an app (api/templates.ts AppBuild). A copy of it (cp_copy.py) asks here, the way
apps/platform.ts does, and what it asked for is built, read and deleted like any other template.
"""
import os
import re
import secrets
from pathlib import Path

from checks_apps import DEPLOY_S, _folder, apps_on
from checks_apps_railpack import need_hosts
from checks_deep_template import drop_template, wait_template
from core import Fail, check
from cp_copy import refuse_production, with_copy

# The Dockerfile is a fixture of this repository. A branch that changes it names itself here.
REPO, REF, FIXTURE = "https://github.com/kortix-ai/platinum", os.environ.get("GIGA_OWN_STORE_REF") or "main", "fixtures/own-store"
STORE_GIB = 64
# On a host that builds in VMs the store is in the build's VM, on its disk: from 64 GiB to this (host-agent buildVMRootGb).
VM_DISK_GIB = 256
SAID = re.compile(r"own-store-fixture: a step's disk is (\d+) KiB")

STANDIN = r"""
const listen = Bun.serve, src = (file: string) => import(`${process.cwd()}/src/${file}`);
const build = async (path: string, req: Request) => {
  const { loopback } = await src('apps/loopback'), { releaseAuth } = await src('apps/platform'), { templatesRoute } = await src('api/templates');
  const auth = releaseAuth({ orgId: process.env.GIGA_ORG!, createdBy: null, config: { volumes: [] } });
  // Of no app: the log of an app's build is read through the app alone.
  const appBuild = { appId: null, commit: null, env: {}, envKey: '', secrets: [], railpack: false, ownStore: true };
  const r = await loopback(templatesRoute, auth, 'POST', path, { body: await req.json(), vars: { appBuild } });
  return Response.json(r.body, { status: r.status });
};
Bun.serve = ((o: any) => listen({ ...o, fetch: (req: Request, server: any) => {
  const path = new URL(req.url).pathname;
  return path.startsWith('/giga/') ? build(path.slice(5), req) : o.fetch(req, server);
} })) as any;
"""

DRIVE = r"""
for path, body in A['builds']:
    code, b = call('POST', '/giga' + path, body)
    seen[path] = b['id'] if code in (200, 201, 202) else None
    if not seen[path]: end('%s answered %s %s' % (path, code, word({'error': (b or {}).get('code')})))
"""


def _disk_gib(ctx, template):
    """How large the disk was that a step of this build ran on."""
    state = wait_template(ctx, template, DEPLOY_S)
    log = str((ctx.req("GET", f"/v1/templates/{template}")[1] or {}).get("buildLogs"))
    if state != "ready":
        raise Fail(f"the build ended {state}: {log[-400:]!r}")
    said = SAID.search(log)
    if not said:
        raise Fail(f"no step of the build said how large its disk is: {log[-400:]!r}")
    return int(said[1]) / 1024 ** 2


def _drop(ctx, name):
    rows = ctx.req("GET", f"/v1/templates?name={name}")[1]
    for t in rows if isinstance(rows, list) else []:
        if t["state"] == "building":
            ctx.req("POST", f"/v1/templates/{t['id']}/cancel")
        drop_template(ctx, t["id"])


@check("apps.build_own_store", "lifecycle", kind="correctness", cost="light", serial=True)
def build_own_store(ctx):
    """A build of a public repository and one of an uploaded folder, each asked for with a store of its own: both end
    ready, and their steps ran on a disk of that store's size, not on the host's."""
    refuse_production(ctx)
    with apps_on(ctx):
        hosts = need_hosts(ctx, "ownStoreV", "own_store", "gives a build a store of its own")
        most = VM_DISK_GIB if any(h["metadata"].get("vmBuildV") for h in hosts) else STORE_GIB
        folder = _folder(ctx, {"Dockerfile": (Path(__file__).parent / FIXTURE / "Dockerfile").read_text()})["context_s3_key"]
        org = ctx.req("GET", "/v1/auth/me", retry_503=False)[1]["orgId"]
        git, up = (f"giga-own-store-{secrets.token_hex(4)}-{kind}" for kind in ("git", "folder"))
        try:
            seen = with_copy(ctx, STANDIN, DRIVE, env={"GIGA_ORG": org}, builds=[
                ["/from-git", {"name": git, "repo": REPO, "ref": REF, "subdir": f"verify/giga/{FIXTURE}", "dockerfile": "Dockerfile"}],
                ["/from-build", {"name": up, "context_s3_key": folder, "dockerfile": "Dockerfile"}]])
            disks = [round(_disk_gib(ctx, seen[path]), 1) for path in ("/from-git", "/from-build")]
        finally:
            for name in (git, up):
                _drop(ctx, name)
    # The file system takes some of it for itself.
    own = [STORE_GIB * 0.9 < gib <= most for gib in disks]
    ctx.metric("builds_in_own_store", sum(own))
    if not all(own):
        raise Fail(f"the steps ran on disks of {disks} GiB, a store of a build's own has {STORE_GIB} to {most}")
