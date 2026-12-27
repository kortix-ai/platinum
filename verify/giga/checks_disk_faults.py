"""disk_faults.py's cases on the platform itself: a volume that one VM has for itself goes to the next one.

volume.disk.*  plain sandboxes: the check deletes the one that has the volume and makes the next, as a deploy of an app
               with a disk would.
apps.disk.*    an app with a disk of its own. There is no such app yet: they skip, with what the platform said.

Those in which a machine goes dark need a target that says how, in meta.machine: a command each for `off` (the machine
the volume is in use on), `again_off` (the one that recovers it, in the middle of that), `gone` (an operator says that
the dark machine is off), `evict` (the cache drops whatever it need not keep) and `on` (all are back). Each is told the
volume in $VOLUME.
"""
import contextlib
import os
import subprocess
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from functools import partial, partialmethod
from urllib.parse import urlsplit

import chaos
import disk_faults as faults
import loadmix as lm
from checks_apps import _folder, _until, apps_on
from checks_deep_network import _expose
from checks_deep_volumes import _VOL, Vols, mount_of, wait_mounted
from checks_flows import ensure_template
from core import Fail, Skip, check

DATA, PORT = "/data", 8080
ASKING = 4  # sandboxes that want the volume at the same time


class Place:
    """What answers at `host`, and the versions of the volume."""

    def __init__(self, ctx, volume):
        self.ctx, self.volume, self.host = ctx, volume, None

    def say(self, method, path):
        code, body, _ = self.ctx.req(method, path, raw=True, retry_503=False, timeout=15, base_url=self.ctx.t.api.rstrip("/"),
                                     headers={"Host": self.host})
        return code, body.decode("utf-8", "replace")

    def versions(self):
        code, b, _ = self.ctx.req("GET", f"/v1/volumes/{self.volume}/commits?limit=200")
        if code != 200:
            raise Fail(f"the versions of {self.volume} -> HTTP {code}: {str(b)[:200]}")
        return b["commits"][::-1]

    def mounts(self):
        return [(v.get("author") or {}).get("mount_id") for v in self.versions()]


# ---- plain sandboxes

def deleted(_ctx, _sid, delete):
    delete()


def killed(ctx, sid, delete):
    """Its VMM dies first, as in a crash."""
    with chaos.KillVmm(ctx, sid):
        delete()


def while_it_saves(fault, ctx, sid, delete):
    """Something happens to the agent of its host in the middle of the last save."""
    host, _ = chaos.KillVmm(ctx, sid).preflight()
    ctx.exec(sid, f"head -c 256M /dev/urandom > {DATA}/fill")
    delete()
    with fault(ctx, host):
        pass


class Boxes(Place):
    """Sandboxes that have the volume one after the other, each for itself. `end`: how each of them ends."""

    def __init__(self, ctx, volume, template, end=deleted):
        super().__init__(ctx, volume)
        self.template, self.end = template, end
        ctx.reserve()
        self.serve(self.ask(threading.Event()))

    def ask(self, over):
        """Ask for the volume until somebody has it, and once more then. The sandbox that got it, or None."""
        end = time.monotonic() + 240
        while True:
            last = over.is_set()
            code, b, _ = self.ctx.req("POST", "/v1/sandboxes", self.ctx.create_body(template=self.template, wait=False, volumes={
                DATA: {"volume": self.volume, "exclusive": True, "share": "private"}}), timeout=180, retry_503=False)
            b = b if isinstance(b, dict) else {}
            if code in (200, 201, 202) and b.get("id"):
                self.ctx.adopt(b["id"])
                over.set()
                return b["id"]
            if code == 404 and b.get("code") == "not_found":
                raise Skip(f"exclusive mounts are not enabled for this org on {self.ctx.t.name}")
            if code != 409 or b.get("code") not in ("volume_in_use", "volume_flushing"):
                raise Fail(f"a create on a volume that is handed over -> HTTP {code}: {str(b)[:200]}")
            if last:
                return None
            if time.monotonic() > end:
                raise Fail(f"nobody got the volume in 240 s: {str(b)[:200]}")
            time.sleep(0.2)

    def serve(self, sid):
        self.ctx.wait_state(sid, {"running"}, timeout=180)
        wait_mounted(self.ctx, sid, mount_of(self.ctx, sid, DATA)["id"])
        self.ctx.exec(sid, f"cat > /app.py <<'EOF'\n{faults.PROGRAM}EOF\nsetsid python3 /app.py >/app.log 2>&1 </dev/null & sleep 0.1")
        self.host = urlsplit(_expose(self.ctx, sid, PORT, public=True)["url"]).netloc
        self.sandbox = sid
        return "live"

    def delete(self):
        code = self.ctx.delete(self.sandbox)
        if code not in (200, 202, 204):
            raise Fail(f"DELETE {self.sandbox} -> HTTP {code}")

    def deploy(self):
        """The next one: of several that ask for the volume since before the delete, the one that gets it."""
        self.ctx.reserve()
        over = threading.Event()
        with ThreadPoolExecutor(ASKING) as pool:
            asked = [pool.submit(self.ask, over) for _ in range(ASKING)]
            try:
                time.sleep(1)
                if over.is_set():
                    raise Fail(f"somebody got the volume while {self.sandbox} had it")
                self.end(self.ctx, self.sandbox, self.delete)
                got = [sid for a in asked if (sid := a.result())]
            finally:
                over.set()
        if len(got) != 1:
            raise Fail(f"{len(got)} sandboxes got the volume, not one: {got}")
        return self.serve(got[0])


def _boxes(ctx, end=deleted):
    template = ensure_template(ctx)
    with _VOL:
        vols = Vols(ctx)
        try:
            volume, _ = vols.make("handover")
            commits, gap = faults.deploys(Boxes(ctx, volume, template, end))
        finally:
            vols.cleanup()
    ctx.metric("volume_handover_commits", commits)
    ctx.metric("volume_handover_longest_gap_s", gap)


@check("volume.disk.handover", "volume", cost="heavy", needs=("fleet",))
def handover(ctx):
    """A volume with a database that commits all the time goes through four sandboxes, each of which has it for itself.
    Of several that ask for it since before its holder is deleted exactly one gets it, with every acknowledged commit."""
    _boxes(ctx)


@check("volume.disk.handover_vmm_killed", "volume", cost="destructive", serial=True)
def handover_vmm_killed(ctx):
    """The same when the VMM of each holder is killed before the delete."""
    lm.load_target(ctx)
    _boxes(ctx, killed)


@check("volume.disk.handover_agent_restarted", "volume", cost="destructive", serial=True)
def handover_agent_restarted(ctx):
    """The same when the host's agent is restarted while it saves the volume of the deleted holder."""
    lm.load_target(ctx)
    _boxes(ctx, partial(while_it_saves, chaos.AgentRestart))


@check("volume.disk.handover_agent_killed", "volume", cost="destructive", serial=True)
def handover_agent_killed(ctx):
    """The same when the agent and its volume daemon are killed while they save it."""
    lm.load_target(ctx)
    _boxes(ctx, partial(while_it_saves, chaos.AgentKill))


# ---- an app with a disk of its own

def others(ctx, volume, sandbox, version):
    """Every way to get at a volume from outside the app that has it, `sandbox` one that runs and `version` an old one of
    the volume: what it is, and how to try it, which says whether it was let in."""
    def ask(method, path, body=None):
        code, b, _ = ctx.req(method, path, body, retry_503=False)
        if code in (200, 201, 202) and path == "/v1/sandboxes":
            ctx.adopt(b["id"])
        return 200 <= code < 300

    box = lambda **how: ctx.create_body(wait=False, volumes={DATA: {"volume": volume, **how}})
    return [
        ("a new sandbox reads it", lambda: ask("POST", "/v1/sandboxes", box(read_only=True))),
        ("a new sandbox has it for itself", lambda: ask("POST", "/v1/sandboxes", box(exclusive=True, share="private"))),
        ("a sandbox that runs mounts it", lambda: ask("POST", f"/v1/sandboxes/{sandbox}/volumes/_", {"volume": volume, "mount_path": DATA, "read_only": True})),
        ("a file is written by the API", lambda: ask("PUT", f"/v1/volumes/{volume}/files/content?path=/outsider")),
        ("an old version is restored", lambda: ask("POST", f"/v1/volumes/{volume}/restore", {"to": version})),
        ("it becomes a shared one", lambda: ask("POST", f"/v1/volumes/{volume}/convert", {"to": "shared"})),
        ("it is deleted", lambda: ask("DELETE", f"/v1/volumes/{volume}")),
    ]


class App(Place):
    """An app that has the volume for itself, as its owner deploys it."""

    def __init__(self, ctx, apps, volume):
        super().__init__(ctx, volume)
        self.apps, self.edits, self.neighbour = apps, 0, None
        try:
            a = apps.create(self.image("serves"), port=PORT, volumes={DATA: {"volume": volume}})
        except Fail as e:
            if "volume_not_shared" not in str(e):
                raise
            raise Skip(f"no app can have a disk of its own here yet: {e}") from None
        self.id, self.host = a["id"], urlsplit(a["url"]).netloc
        apps.live(self.id, a["deployment"]["id"])

    def image(self, does):
        return _folder(self.ctx, {"Dockerfile": 'FROM python:3.12-alpine\nCOPY app.py does /app/\nCMD ["python3", "/app/app.py"]\n',
                                  "app.py": faults.PROGRAM, "does": does})

    def deploy(self, image=None, cmd=None, env=None):
        self.edits += 1
        if image:
            d = self.apps.call("POST", f"/{self.id}/deploy", {"source": self.image(image)})
        elif cmd:
            d = self.apps.call("PATCH", f"/{self.id}", {"start_cmd": ["python3", "/app/app.py", cmd]})
        else:  # an edit in any case, also when it says the same as the last one
            d = self.apps.call("PATCH", f"/{self.id}", {"runtime_env": {"DOES": {"value": env or "serves"}, "EDIT": {"value": str(self.edits)}}})
        return self.apps.ended(self.id, d["deployment"]["id"])["status"]

    def state(self):
        return self.apps.call("GET", f"/{self.id}")["state"]

    def stop(self):
        self.apps.call("POST", f"/{self.id}/stop")
        _until("the app to be stopped", lambda: self.state() == "stopped", 60)

    def start(self):
        d = self.apps.call("POST", f"/{self.id}/start").get("deployment")
        if d:
            self.apps.live(self.id, d["id"])

    def outsiders(self):
        if not self.neighbour:
            self.neighbour, _ = self.ctx.create()
        return [what for what, ask in others(self.ctx, self.volume, self.neighbour, self.versions()[0]["id"]) if ask()]

    def machine(self, what):
        subprocess.run(["bash", "-c", self.ctx.t.meta["machine"][what]], check=True, timeout=900, env={**os.environ, "VOLUME": self.volume})

    host_off = partialmethod(machine, "off")
    again_off = partialmethod(machine, "again_off")
    evict = partialmethod(machine, "evict")
    person = partialmethod(machine, "gone")


_NO_DISKS = {}  # target -> why no app can have a disk there. Asked once in a run: turning Apps on takes a minute


@contextlib.contextmanager
def _app(ctx, *machine):
    """An app with a disk of its own. `machine`: what the check does to machines (meta.machine); all are on after it."""
    lacks = [what for what in machine if what not in (ctx.t.meta.get("machine") or {})]
    if lacks:
        raise Skip(f"{ctx.t.name} does not say how a machine goes dark: meta.machine has no {', '.join(lacks)}")
    if ctx.t.name in _NO_DISKS:
        raise Skip(_NO_DISKS[ctx.t.name])
    with _VOL:
        vols = Vols(ctx)
        try:
            with apps_on(ctx) as apps:
                volume, _ = vols.make("app-disk")
                try:
                    app = App(ctx, apps, volume)
                except Skip as e:
                    _NO_DISKS[ctx.t.name] = str(e)
                    raise
                try:
                    yield app
                finally:
                    if machine:
                        app.machine("on")
        finally:
            vols.cleanup()


def _measured(ctx, result):
    commits, gap = result
    ctx.metric("apps_disk_commits", commits)
    ctx.metric("apps_disk_longest_gap_s", gap)


@check("apps.disk.deploys", "lifecycle", cost="heavy", serial=True)
def app_deploys(ctx):
    """An app with a database on its disk is deployed three times while it commits: every acknowledged commit is there."""
    with _app(ctx) as app:
        _measured(ctx, faults.deploys(app))


@check("apps.disk.failed_releases", "lifecycle", cost="heavy", serial=True)
def app_failed_releases(ctx):
    """A release that fails before it writes gives the disk back by itself. One of other code that wrote does not, nor
    does a failed fix after it that has the image and the command of the release before."""
    with _app(ctx) as app:
        _measured(ctx, faults.failed_releases(app))


@check("apps.disk.other_command", "lifecycle", cost="heavy", serial=True)
def app_other_command(ctx):
    """The same image with another start command is other code: after it wrote and failed nothing starts by itself."""
    with _app(ctx) as app:
        _measured(ctx, faults.other_command(app))


@check("apps.disk.by_variable", "lifecycle", cost="heavy", serial=True)
def app_by_variable(ctx):
    """A variable switches a migration on. The release before comes back by itself, cannot read the data, and the app says
    that it is down; a fix has every acknowledged commit."""
    with _app(ctx) as app:
        _measured(ctx, faults.by_variable(app))


@check("apps.disk.nobody_else", "lifecycle", cost="heavy", serial=True)
def app_nobody_else(ctx):
    """Whether the app runs, is stopped or is between two VMs: nobody else mounts its disk, writes to it or deletes it."""
    with _app(ctx) as app:
        _measured(ctx, faults.nobody_else(app))


@check("apps.disk.host_lost", "lifecycle", cost="destructive", serial=True)
def app_host_lost(ctx):
    """The app's machine goes dark. Nothing serves until a person says that it is off; then every commit is there."""
    with _app(ctx, "off", "gone", "on") as app:
        _measured(ctx, faults.host_lost(app))


@check("apps.disk.host_lost_evicted", "lifecycle", cost="destructive", serial=True)
def app_host_lost_evicted(ctx):
    """The same when the cache has dropped all it need not keep before anybody says so."""
    with _app(ctx, "off", "evict", "gone", "on") as app:
        _measured(ctx, faults.host_lost(app, evict=True))


@check("apps.disk.host_lost_twice", "lifecycle", cost="destructive", serial=True)
def app_host_lost_twice(ctx):
    """The same when the machine that recovers the disk goes dark in the middle of that."""
    with _app(ctx, "off", "again_off", "gone", "on") as app:
        _measured(ctx, faults.host_lost(app, twice=True))
