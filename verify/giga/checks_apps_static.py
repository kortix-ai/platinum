"""Static sites (/v1/apps, source kind `static`): a folder's files served as they are, with no VM. Beside checks_apps.py,
whose rules hold here too: Apps is turned on for this org alone, and put back after. No sandbox host is needed."""
import hashlib
import io
import tarfile
import tempfile
import threading
import time
from http.client import HTTPConnection, HTTPSConnection
from pathlib import Path
from urllib.parse import urlsplit

from checks_apps import _named, _pt, _until, apps_on
from checks_cli_volume_labels import _cli
from checks_deep_template import upload_presigned
from core import Fail, Skip, check

SOON_S = 30


def _site(ctx, files):
    """These files, uploaded as a static site; the source an app deploys them from."""
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w:gz") as t:
        for name, body in files.items():
            info = tarfile.TarInfo(name)
            info.size = len(body)
            t.addfile(info, io.BytesIO(body))
    code, up, _ = ctx.req("POST", "/v1/apps/static/presign", {"size_bytes": len(raw.getvalue())}, retry_503=False)
    if code == 503:
        raise Skip(f"static sites need object storage on {ctx.t.name}: {str(up)[:120]}")
    if code != 200:
        raise Fail(f"POST /v1/apps/static/presign -> HTTP {code}: {str(up)[:200]}")
    upload_presigned(ctx, up["upload_url"], raw.getvalue())
    return {"kind": "static", "bundle_s3_key": up["key"]}


def _ask(ctx, app, path, method="GET", **headers):
    """What a visitor of the app gets, no redirect followed: status, headers, body."""
    u = urlsplit(ctx.t.api)
    c = (HTTPSConnection if u.scheme == "https" else HTTPConnection)(u.hostname, u.port, timeout=30)
    try:
        c.request(method, path, headers={"Host": urlsplit(app["url"]).netloc, **headers})
        r = c.getresponse()
        return r.status, {k.lower(): v for k, v in r.getheaders()}, r.read()
    finally:
        c.close()


class _Visitor:
    """Asks for the home page all the time: how often, and what was no page of the site's."""

    def __init__(self, ctx, app, pages):
        self.asked, self.lost, self._over = 0, [], threading.Event()

        def go():
            while not self._over.is_set():
                try:
                    code, _, body = _ask(ctx, app, "/")
                except OSError as e:
                    code, body = 0, repr(e).encode()
                self.asked += 1
                if code != 200 or body not in pages:
                    self.lost.append((code, body[:80]))
                self._over.wait(0.05)
        self._t = threading.Thread(target=go, daemon=True)

    def __enter__(self):
        self._t.start()
        return self

    def __exit__(self, *_):
        self._over.set()
        self._t.join(35)


class _Browser:
    """Shows a page with its style and script, as a browser does: what it keeps and may still use it does not ask for."""

    def __init__(self, ctx, app):
        self.ctx, self.app, self.kept, self.unchanged = ctx, app, {}, 0

    def reload(self, files, when):
        for name in ("index.html", "style.css", "app.js"):
            path = "/" + name.removesuffix("index.html")
            fresh, etag, body = self.kept.get(name, (False, None, None))
            if not fresh:
                code, h, got = _ask(self.ctx, self.app, path, **({"If-None-Match": etag} if etag else {}))
                if code == 304 and not got:
                    self.unchanged += 1
                elif code == 200:
                    body = got
                    self.kept[name] = ("max-age=0" not in h.get("cache-control", "max-age=0"), h.get("etag"), got)
                else:
                    raise Fail(f"{when}: {path} -> HTTP {code}, {len(got)} bytes")
            if body != files[name]:
                raise Fail(f"{when} shows {path} as {body!r}, want {files[name]!r}")


@check("apps.static_site", "lifecycle", kind="correctness", cost="light", serial=True)
def static_site(ctx):
    """A folder of files is online with no VM. A second deploy and a rollback change its pages and lose no visit, a large
    file is whole, stop and start work, and of a deleted site nothing is served, nor of it by the next one under its name."""
    missing = b"<h1>nothing here</h1>"
    large = hashlib.shake_256(b"giga").digest(3 * 2**20 + 123)  # sent in pieces, as every file over 1 MiB
    one = {"index.html": b"<h1>one</h1>", "docs/index.html": b"<h1>docs</h1>", "old.html": b"only in one", "style.css": b"h1{color:red}", "app.js": b"one()", "404.html": missing, "large.bin": large}
    two = {"index.html": b"<h1>two</h1>", "new.html": b"only in two", "style.css": b"h1{color:blue}", "app.js": b"two()", "404.html": missing}
    paths = ("/", "/docs/", "/old.html", "/new.html", "/style.css", "/app.js", "/no/such/page")

    def want(files):
        return {p: (200, files[f]) if (f := p[1:] + "index.html" * p.endswith("/")) in files else (404, files.get("404.html", b"Not Found\n")) for p in paths}

    with apps_on(ctx) as apps:
        a = apps.create(_site(ctx, one))
        me = a["id"]
        got = lambda app: {p: (r[0], r[2]) for p in paths for r in [_ask(ctx, app, p)]}

        def serves(app, files, when):
            try:
                _until(when, lambda: got(app) == want(files), SOON_S, 0.5)
            except Fail:
                raise Fail(f"{when}: {({p: (c, b[:60]) for p, (c, b) in got(app).items() if (c, b) != want(files)[p]})}")

        apps.live(me, a["deployment"]["id"])
        serves(a, one, "the first release's pages")
        if vm := apps.call("GET", f"/{me}")["currentSandboxId"]:
            raise Fail(f"a static site has a VM, {vm}")
        code, h, _ = _ask(ctx, a, "/docs?x=1")
        if (code, h.get("location")) != (308, "/docs/?x=1"):
            raise Fail(f"a folder asked for without its slash -> HTTP {code}, location {h.get('location')}")

        browser = _Browser(ctx, a)
        browser.reload(one, "the first visit")
        browser.reload(one, "a reload with nothing new")
        if browser.unchanged != 3:
            raise Fail(f"a reload with nothing new got {browser.unchanged} answers of 304 for 3 files")

        code, _, body = _ask(ctx, a, "/large.bin")
        if code != 200 or hashlib.sha256(body).digest() != hashlib.sha256(large).digest():
            raise Fail(f"the large file -> HTTP {code}, {len(body)} bytes, want these {len(large)}")
        code, h, body = _ask(ctx, a, "/large.bin", Range="bytes=2000000-")
        if (code, h.get("content-range")) != (206, f"bytes 2000000-{len(large) - 1}/{len(large)}") or body != large[2000000:]:
            raise Fail(f"the rest of the large file -> HTTP {code}, {h.get('content-range')}, {len(body)} bytes")
        code, h, _ = _ask(ctx, a, "/large.bin", "HEAD")
        if (code, h.get("content-length")) != (200, str(len(large))):
            raise Fail(f"HEAD of the large file -> HTTP {code}, length {h.get('content-length')}")

        with _Visitor(ctx, a, (one["index.html"], two["index.html"])) as v:
            apps.live(me, apps.call("POST", f"/{me}/deploy", {"source": _site(ctx, two)})["deployment"]["id"])
            serves(a, two, "the second release's pages")
            browser.reload(two, "one reload after a deploy")
            apps.live(me, apps.call("POST", f"/{me}/rollback", {"to_release": 1})["deployment"]["id"])
            serves(a, one, "the first release's pages after a rollback")
            browser.reload(one, "one reload after a rollback")
        ctx.metric("apps_static_releases", len(apps.call("GET", f"/{me}/deployments")))
        ctx.metric("apps_static_requests", v.asked)
        ctx.metric("apps_static_lost", len(v.lost))
        if v.lost:
            raise Fail(f"{len(v.lost)} of {v.asked} visits failed during a deploy and a rollback: {v.lost[0]}")

        apps.call("POST", f"/{me}/stop")
        _until("the stopped site to answer 503", lambda: _ask(ctx, a, "/")[0] == 503, SOON_S, 0.5)
        apps.call("POST", f"/{me}/start")
        serves(a, one, "the pages of the site started again")

        apps.call("DELETE", f"/{me}")
        _until("every page of the deleted site to be a 404 that is not its own", lambda: all(c == 404 and b != missing for c, b in got(a).values()), SOON_S, 0.5)
        for path in (f"/{me}", f"/{me}/deployments"):
            apps.call("GET", path, ok=(404,))
        if any(x["id"] == me for x in apps.call("GET", "")):
            raise Fail("the deleted site is still listed")
        another = {"index.html": b"<h1>another</h1>"}
        b = apps.create(_site(ctx, another), slug=a["slug"])
        apps.live(b["id"], b["deployment"]["id"])
        serves(b, another, "a new site under the deleted one's name")


@check("apps.cli_static", "lifecycle", kind="correctness", cost="light", serial=True)
def cli_static(ctx):
    """pt app deploy <folder> --static puts a folder online with no Dockerfile and no port, leaves its env file out and
    says so; with --spa a path with no file is the app's page. The same command again deploys the folder as it is now."""
    slug = f"giga-static-{int(time.time())}"
    with _cli() as cli, tempfile.TemporaryDirectory(prefix="giga-app-") as tmp, apps_on(ctx) as apps:
        src = Path(tmp) / slug
        (src / "assets").mkdir(parents=True)
        (src / "assets/app.js").write_text("run()")
        (src / ".env").write_text("TOKEN=giga-not-served")
        for page in ("<h1>one</h1>", "<h1>two</h1>"):
            (src / "index.html").write_text(page)
            code, said = _pt(ctx, cli, "deploy", str(src), "--static", "--spa", "--wait")
            a = _named(apps, slug)
            if code or not a:
                raise Fail(f"pt app deploy --static --wait exited {code}: {said[-300:]}")
            want = {"/": (200, page), "/any/page": (200, page), "/assets/app.js": (200, "run()"), "/assets/no.js": (404, "Not Found\n"), "/.env": (404, "Not Found\n")}
            if ".env" not in said:
                raise Fail(f"the env file is left out, and nothing says so: {said[-300:]}")
            _until(f"the folder with {page} to be served", lambda: {p: apps.visit(a, p) for p in want} == want, SOON_S, 0.5)
        ctx.metric("apps_cli_static_deploys", len(apps.call("GET", f"/{a['id']}/deployments")))
