"""The port of an app whose owner gave none: the one its Dockerfile exposes."""
import os

from checks_apps import _name, _until, apps_on
from core import Fail, check

# verify/giga/fixtures/expose of this repository. A branch that changes it names itself here.
SOURCE = {"kind": "git", "repo": "https://github.com/kortix-ai/platinum", "ref": os.environ.get("GIGA_EXPOSE_REF") or "main",
          "subdir": "verify/giga/fixtures/expose", "dockerfile": "Dockerfile"}


@check("apps.port_from_dockerfile", "lifecycle", kind="correctness", cost="light", serial=True)
def port_from_dockerfile(ctx):
    """An app made from a repository without a port, whose Dockerfile runs nginx and has EXPOSE 80, goes live on 80 and answers; its log says where the port is from."""
    with apps_on(ctx) as apps:
        a = apps.call("POST", "", {"slug": _name(ctx), "source": SOURCE})
        apps.made.append(a["id"])
        d = apps.live(a["id"], a["deployment"]["id"])
        port = apps.call("GET", f"/{a['id']}")["port"]
        if port != 80:
            raise Fail(f"its Dockerfile has EXPOSE 80, and the app's port is {port}")
        log = apps.call("GET", f"/{a['id']}/deployments/{d['id']}/logs?cursor=0")["text"]
        if "[platinum] The app's port is 80, from EXPOSE in its Dockerfile." not in log:
            raise Fail(f"the log does not say where the port is from: {log[-600:]!r}")
        _until("the app to answer", lambda: apps.visit(a)[0] == 200, 60)
        ctx.metric("apps_port_from_dockerfile", port)
