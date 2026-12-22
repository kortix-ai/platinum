"""platinum.dev/cm/<id>: the QR printed on a mailed card (apps/web/app/cm/[id], PR #3246).

The web origin is the target's: api.platinum.dev -> platinum.dev, api-staging -> staging,
api-dev -> dev. A target with no public web (the load lane) serves THIS checkout's apps/web
itself: bun install + next build into a cache keyed by the apps/web content (rebuilt only when
the web app changes, one build kept), then next start on 127.0.0.1 for the duration of the
check. A web behind Vercel's SSO wall (Dev and Staging previews) skips. Read-only, no key:
anonymous GETs exactly as a phone that scanned the card makes them. Safe on prod.
"""
from __future__ import annotations

import contextlib
import fcntl
import hashlib
import json
import os
import pathlib
import random
import re
import shutil
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

import gutil as g
from core import Fail, Skip, check

WEB = {
    "api.platinum.dev": "https://platinum.dev",
    "api-staging.platinum.dev": "https://staging.platinum.dev",
    "api-dev.platinum.dev": "https://dev.platinum.dev",
}
# The footer's Privacy link, with whatever attributes the site gives it. #3594 (5c7f48fda, 2026-11-21) added
# class="hit-area-y-3 hit-area-x-2" to every footer link; the literal 'href="/privacy">Privacy</a>' then failed
# web.cm_qr_link and web.contact_booking on every head on the lane (#3666, #3667, #3669, 13:37-13:50 UTC).
# #3725 (the shared site footer) names it "Privacy policy" on /contact; the /cm card page keeps "Privacy".
PRIVACY_LINK = re.compile(r'<a\s[^>]*\bhref="/privacy"[^>]*>Privacy(?: [Pp]olicy)?</a>')


def _has(marker, body: str) -> bool:
    """A marker is a literal the page must contain, or a compiled pattern it must match."""
    return bool(marker.search(body)) if isinstance(marker, re.Pattern) else marker in body


def _shown(marker) -> str:
    return marker.pattern if isinstance(marker, re.Pattern) else marker


# One printed id and what its page must show (apps/web/lib/cm-links.ts; test_web_cm.py keeps them in step).
CARD_ID = "gs9yr6"
MUST = (
    "less than Daytona’s on-demand list",                        # the card's page line (copy.md "page line")
    "35% less per hour.",                                        # the card's own front headline (the card opening)
    'href="/dashboard?ref=cm_gs9yr6">Open the dashboard',        # self-serve stays one click away (ref: a sign-up from a card)
    'href="mailto:hello@platinum.dev?subject=n8n%20%C3%97%20Platinum',   # the reply is a plain link
    ">Email us <",                                               # email is always one of the choices
    PRIVACY_LINK,                                                # the privacy link (owner: a link, no notice sentence)
    'content="noindex, nofollow"',
)
NEVER = ('http-equiv="refresh"',)   # the page must not navigate anywhere on its own
UNKNOWN_ID = "zzzzzz"


# Every web check's User-Agent. It must read as a monitor to the card page's bot filter (apps/web/lib/cm-scan.ts
# BOT): /cm/<id> records a scan for any other browser-like UA over 20 characters. 2026-11-14 01:48:53Z a prod run of
# web.cm_qr_link with "giga-eval/1 (Mozilla/5.0 compatible)" counted as a scan of the real card gs9yr6.
UA = "giga-eval/1 monitor (Mozilla/5.0 compatible)"


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


_OPENER = urllib.request.build_opener(_NoRedirect)


def web_origin(api: str) -> str | None:
    host = urllib.parse.urlsplit(api).hostname or ""
    return WEB.get(host)


def _get(url: str, timeout=30):
    """(status, {header: value} lower-cased, body text, wall ms) with redirects NOT followed."""
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    t0 = time.perf_counter()
    try:
        r = _OPENER.open(req, timeout=timeout)
        code, hdrs, body = r.status, {k.lower(): v for k, v in r.headers.items()}, r.read()
    except urllib.error.HTTPError as e:
        code, hdrs, body = e.code, {k.lower(): v for k, v in (e.headers or {}).items()}, e.read() or b""
    return code, hdrs, body.decode("utf-8", "replace"), (time.perf_counter() - t0) * 1000.0


def _fetch(url: str):
    """_get, following one redirect that stays on platinum.dev (prod's apex answers 307 to www),
    never an SSO wall: a phone follows the same hop."""
    code, hdrs, body, ms = _get(url)
    loc = hdrs.get("location", "")
    host = urllib.parse.urlsplit(urllib.parse.urljoin(url, loc)).hostname or ""
    if 300 <= code < 400 and (host == "platinum.dev" or host.endswith(".platinum.dev")):
        code, hdrs, body, ms2 = _get(urllib.parse.urljoin(url, loc))
        ms += ms2
    return code, hdrs, body, ms


def _behind_sso(code: int, hdrs: dict) -> bool:
    loc = hdrs.get("location", "")
    return code in (401, 403) or (300 <= code < 400 and ("vercel.com" in loc or "sso" in loc.lower()))


REPO = pathlib.Path(__file__).resolve().parents[2]
WEB_SRC = REPO / "apps" / "web"
# What `bun run build` reads: the web app, plus what it reads from the repo root (sync-docs.mjs: docs/ and the
# skill page; the /ptxp routes: ptxp/docs, ptxp/prompts, ptxp/install.sh, reports/experience/numbers.json).
BUILD_INPUTS = ("apps/web", "docs", "skills/platinum", "ptxp/docs", "ptxp/prompts", "ptxp/install.sh", "reports/experience")
SKIP_DIRS = {"node_modules", ".next", ".source", ".vercel", ".turbo"}


def _files(src: pathlib.Path):
    return sorted(p for p in src.rglob("*") if p.is_file() and not (set(p.relative_to(src).parts) & SKIP_DIRS))


def _web_key(src: pathlib.Path) -> str:
    """Content hash of the build inputs (sources only): a build is reused until one of them changes.
    src is the repo root, or (tests) any single directory."""
    h = hashlib.sha256()
    paths = [src / d for d in BUILD_INPUTS if (src / d).exists()] or [src]
    for d in paths:
        for f in ([d] if d.is_file() else _files(d)):
            h.update(str(f.relative_to(src)).encode()); h.update(f.read_bytes())
    return h.hexdigest()[:16]


def _bun() -> str:
    b = g.find_tool("bun")
    if not b:
        raise Skip("no bun to serve the web app locally")
    return b


def _node_env(top: pathlib.Path) -> dict:
    """The build's environment. The web app's scripts call `node` (sync-docs.mjs), and a nested `bun run` does not
    keep `bun --bun`'s node alias: on a host without node (the bench, 2026-11-13) the build died at
    "node: command not found". There, a `node` that is bun goes first on PATH."""
    env = dict(os.environ, NEXT_TELEMETRY_DISABLED="1", CI="1")
    if shutil.which("node", path=env.get("PATH")):
        return env
    shim = top / ".bin"
    shim.mkdir(parents=True, exist_ok=True)
    node = shim / "node"
    if not os.path.lexists(node):
        node.symlink_to(_bun())
    env["PATH"] = f"{shim}{os.pathsep}{env.get('PATH', '')}"
    return env


# A failed build's whole output, next to the lock (outside the pruned cache dir), so the failure can be read afterwards.
BUILD_LOG = "giga-web-build.log"
# Where a failed build names its problem: Next (webpack and Turbopack), tsc, bun install. Searched in this order.
_BUILD_ERRORS = (
    re.compile(r"Build error occurred|Turbopack build failed|Failed to compile"),
    re.compile(r"Module not found|Can't resolve|Type error:|error TS\d+"),
    re.compile(r"\berror\b|ERR!", re.I),
)
_ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")


def build_excerpt(out: str, limit: int = 700) -> str:
    """The part of a failed build's output that says what broke, on one line: from just before the first error
    marker, else the tail. 2026-11-14 (gate on 3d4bf8355): the last 300 characters held only Next's docs link,
    ".../messages/module-not-found", and the module that was not found was lost with the build dir."""
    lines = [l.rstrip() for l in _ANSI.sub("", out).splitlines() if l.strip()]
    for pat in _BUILD_ERRORS:
        at = next((i for i, l in enumerate(lines) if pat.search(l)), None)
        if at is not None:
            text = " | ".join(l.strip() for l in lines[max(0, at - 1):])   # Turbopack prints the file the line before
            return text[:limit] + ("…" if len(text) > limit else "")
    text = " | ".join(l.strip() for l in lines)
    return ("…" if len(text) > limit else "") + text[-limit:]


def _install_and_build(web: pathlib.Path, env: dict):
    """None when apps/web installed and built; else (the step that failed, its whole output)."""
    for cmd, limit in (([_bun(), "install", "--frozen-lockfile"], 600), ([_bun(), "--bun", "run", "build"], 900)):
        r = subprocess.run(cmd, cwd=web, env=env, capture_output=True, text=True, timeout=limit)
        if r.returncode != 0:
            return " ".join(cmd[1:]), (r.stdout or "") + (r.stderr or "")
    return None


# Builds kept per cache, least recently used dropped first (2026-11-16). One build was kept, and lane runs alternate
# between trees whose apps/web or docs differ (main, a web PR's merge, the gate's candidate), so ~60% of rolls missed
# and spent ~200 s building inside the light tier, its floor. A build is ~1.4 GB (node_modules ~1.1 GB); the bench
# disk was grown to 90 GB the same day.
WEB_BUILDS_KEPT = 4
# Written into a build's top dir only once install and build have both finished. A build's .next/BUILD_ID is not
# proof: 2026-12-06 a gate stopped by SIGINT mid-build left BUILD_ID without .next/server/preview-props.json, and
# the next gate (d41fa8081, same web inputs) reused it, so `next start` threw ENOENT on every request and all 14
# web.* checks failed with "the local web app never answered".
BUILT_MARK = ".giga-built"


def _prune_builds(root: pathlib.Path, top: pathlib.Path):
    """Make room for `top`: drop it if a failed attempt left it, and every build past the newest WEB_BUILDS_KEPT - 1."""
    shutil.rmtree(top, ignore_errors=True)
    others = sorted((p for p in root.iterdir() if p != top), key=lambda p: p.stat().st_mtime, reverse=True)
    for old in others[WEB_BUILDS_KEPT - 1:]:
        shutil.rmtree(old, ignore_errors=True)


def _env_key(build_env: dict | None) -> str:
    """The part of a build's cache key its extra environment adds: '' for none, so the default build keeps its key."""
    if not build_env:
        return ""
    return "-" + hashlib.sha256(json.dumps(sorted(build_env.items())).encode()).hexdigest()[:8]


def _built(repo: pathlib.Path, note=lambda msg: None, build_env: dict | None = None) -> pathlib.Path:
    """A built copy of apps/web in the cache, in the repo's layout (one kept); installs and builds on a miss.
    A failed build is tried once more from a fresh copy: 2026-11-14 (gate on 3d4bf8355) web.cm_qr_link's build
    died at module-not-found and the next check rebuilt the same tree and passed. The failure's whole output stays
    in BUILD_LOG; a retry that builds is reported through note(), a second failure fails with the error lines."""
    root = pathlib.Path(os.environ.get("XDG_CACHE_HOME") or pathlib.Path.home() / ".cache") / "giga-web"
    top = root / (_web_key(repo) + _env_key(build_env))
    web = top / "apps" / "web"
    if (top / BUILT_MARK).exists():
        os.utime(top)                                # used now: the last to be dropped
        return web
    root.mkdir(parents=True, exist_ok=True)
    log = root.parent / BUILD_LOG
    # One build at a time: the release gate runs light checks two wide, and web.cm_qr_link and web.contact_booking
    # both land here on a miss. 2026-11-13 (gate on c9ba0e394): both copied into the same dir and the second died
    # "FileExistsError: ... giga-web/<key>/apps/web". The lock sits outside root, whose entries are pruned below.
    with open(root.parent / "giga-web.lock", "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if (top / BUILT_MARK).exists():   # built by the check that held the lock first
            os.utime(top)
            return web
        first = None
        for attempt in (1, 2):
            _prune_builds(root, top)
            for d in BUILD_INPUTS:
                s = repo / d
                if s.is_file():
                    (top / d).parent.mkdir(parents=True, exist_ok=True); shutil.copy2(s, top / d)
                elif s.exists():
                    shutil.copytree(s, top / d, ignore=shutil.ignore_patterns(*SKIP_DIRS))
            # The copy has no .git: the docs' last-modified dates (apps/web/scripts/docs-lastmod.mjs) come from the checkout's.
            failed = _install_and_build(web, {**_node_env(top), "PT_LASTMOD_GIT_DIR": str(repo), **(build_env or {})})
            if not failed:
                break
            step, out = failed
            with open(log, "w" if attempt == 1 else "a") as f:
                f.write(f"== attempt {attempt}: {step} failed (build key {top.name}, {time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())})\n{out}\n")
            shutil.rmtree(top, ignore_errors=True)
            if attempt == 2:
                raise Fail(f"local web build failed twice at {step}: {build_excerpt(out)} (whole output: {log})")
            first = f"{step}: {build_excerpt(out, 300)}"
        if first:
            note(f"local web build failed once, then built from a fresh copy: {first} (whole output: {log})")
        shutil.rmtree(web / ".next" / "cache", ignore_errors=True)   # build-only cache; next start does not read it
        (top / BUILT_MARK).write_text(time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()) + "\n")
        return web


# `next start` gets a port below Linux's ephemeral range (32768-60999). A port taken with bind(("127.0.0.1", 0))
# is IN that range and free only at that instant: the gate runs light checks 6 wide next to 132 sandboxes, whose
# outgoing connections take ephemeral ports, and 2026-12-06 (gate on d41fa8081) two of 14 web checks lost theirs
# between the pick and next's listen. next exited "Failed to start server. Is port in use?" into /dev/null and
# the check probed a dead port for 60 s. Same lesson as giga's guest test ports (#3934).
LOW_PORTS = (20000, 32767)
START_TRIES = 3


def _free_low_port() -> int:
    for _ in range(50):
        port = random.randint(*LOW_PORTS)
        with socket.socket() as s:
            try:
                s.bind(("127.0.0.1", port))
            except OSError:
                continue
        return port
    raise Fail(f"no free port in {LOW_PORTS[0]}-{LOW_PORTS[1]} after 50 tries")


def _answers(proc, url: str, tries: int = 120) -> bool:
    """True once url answers 200 or 404; False at once when the server exits, or after tries x 0.5 s."""
    for _ in range(tries):
        if proc.poll() is not None:
            return False
        try:
            if _get(url, timeout=5)[0] in (200, 404):
                return True
        except OSError:
            pass
        time.sleep(0.5)
    return False


def _stop(proc, log) -> str:
    """Stop a server that did not come up; the last 300 characters of what it printed."""
    with contextlib.suppress(ProcessLookupError):
        os.killpg(proc.pid, 15)
    with contextlib.suppress(Exception):
        proc.wait(timeout=10)
    log.seek(0)
    return log.read().decode(errors="replace").strip()[-300:]


@contextlib.contextmanager
def _local_origin(note=lambda msg: None, build_env: dict | None = None):
    """This checkout's web app on 127.0.0.1 (the lane has no public web). note: the check's ctx.note. build_env: extra
    environment for its build and `next start` (a NEXT_PUBLIC_ switch a check needs on), built and cached apart."""
    if not (WEB_SRC / "package.json").exists():
        raise Skip(f"no apps/web in this checkout ({WEB_SRC})")
    dst = _built(REPO, note, build_env)
    proc, origin, why = None, None, []
    for attempt in range(1, START_TRIES + 1):
        port = _free_low_port()
        log = tempfile.TemporaryFile()
        proc = subprocess.Popen([_bun(), "--bun", "node_modules/.bin/next", "start", "-p", str(port), "-H", "127.0.0.1"],
                                cwd=dst, env={**_node_env(dst.parent.parent), **(build_env or {})},
                                stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
        origin = f"http://127.0.0.1:{port}"
        if _answers(proc, f"{origin}/cm/{CARD_ID}"):
            break
        rc = proc.poll()   # before _stop: a server stopped here after 60 s of silence did not exit by itself
        out = _stop(proc, log)
        why.append(f"port {port}: {'exited ' + str(rc) if rc is not None else 'no answer in 60 s'}{': ' + out if out else ''}")
        proc = None
    if proc is None:
        raise Fail("the local web app never answered on 127.0.0.1 (" + "; ".join(why) + ")")
    if why:
        note("local next start answered on try " + str(len(why) + 1) + " after: " + "; ".join(why))
    try:
        yield origin
    finally:
        with contextlib.suppress(ProcessLookupError):
            os.killpg(proc.pid, 15)
        with contextlib.suppress(Exception):
            proc.wait(timeout=10)


@check("web.cm_qr_link", "web", kind="correctness", cost="light")
def web_cm_qr_link(ctx):
    """A printed card's /cm/<id> answers 200 with its offer, the reply only as a mailto link, the dashboard,
    the privacy link and noindex, styled (every linked stylesheet loads); an unknown id is the site's 404."""
    origin = web_origin(ctx.t.api)
    if not origin:   # the lane: serve this checkout's web app and test the real page there
        with _local_origin(ctx.note) as local:
            ctx.note("cm page served by this checkout: local next start (no public web on this target)")
            return _assert_page(ctx, local)
    return _assert_page(ctx, origin)


def _assert_page(ctx, origin: str):
    code, hdrs, body, ms = _fetch(f"{origin}/cm/{CARD_ID}")
    if _behind_sso(code, hdrs):
        raise Skip(f"{origin} is behind Vercel SSO for anonymous visitors ({code})")
    ctx.metric("cm_page_ms", round(ms, 1))
    if code != 200:
        raise Fail(f"GET {origin}/cm/{CARD_ID} -> {code}, wanted 200 (the QR on a printed card)")
    missing = [_shown(m) for m in MUST if not _has(m, body)]
    if missing:
        raise Fail(f"/cm/{CARD_ID} is missing {missing}")
    found = [n for n in NEVER if n in body]
    if found:
        raise Fail(f"/cm/{CARD_ID} navigates on its own: {found}")
    # The text alone is not the page: a build whose stylesheets 404 renders unstyled (Times, blue links, browser
    # buttons) with every string above in place. Each stylesheet the page links must load as CSS.
    sheets = sorted(set(re.findall(r'<link rel="stylesheet" href="([^"]+)"', body)))
    if not sheets:
        raise Fail(f"/cm/{CARD_ID} links no stylesheet: it would render unstyled")
    broken = []
    for href in sheets:
        scode, shdrs, sbody, _ = _fetch(urllib.parse.urljoin(f"{origin}/cm/{CARD_ID}", href))   # prod: apex -> www
        if scode != 200 or "css" not in shdrs.get("content-type", "") or not sbody.strip():
            broken.append(f"{href} -> {scode} {shdrs.get('content-type', '')}".strip())
    if broken:
        raise Fail(f"/cm/{CARD_ID} stylesheets do not load: {broken}")
    code, hdrs, _, _ = _fetch(f"{origin}/cm/{UNKNOWN_ID}")
    if _behind_sso(code, hdrs):
        raise Skip(f"{origin} is behind Vercel SSO for anonymous visitors ({code})")
    if code != 404:
        raise Fail(f"GET {origin}/cm/{UNKNOWN_ID} -> {code}, wanted the site's 404")


# /contact (apps/web/app/contact): the site's "Talk to us" page. Book a 20-min call is the owner's booking page tagged
# utm_source=site + utm_content=contact (lib/cm-links.ts bookingUrl, built on the server), Email us is a plain
# mailto, and the inquiry form still posts to /v1/contact. Owner, 2026-11-13: "better contact page ... add cal link".
# The form's email field. Before #3725 it was a bare input with aria-label="Email"; #3725 gives it a visible label
# ("Work email", components/ui Field). Both render one <input type="email">.
EMAIL_INPUT = re.compile(r'<input\s[^>]*\btype="email"')
CONTACT_MUST = (
    "Talk to us.",
    "Book a 20-min call",
    'href="mailto:hello@platinum.dev?subject=Platinum"',
    EMAIL_INPUT,                     # the inquiry form is still there (contact-form.tsx)
    PRIVACY_LINK,
    "<title>Contact",                # layout.tsx appends the site suffix ("Contact — Platinum")
)
_BOOKING_HREF = re.compile(r'href="(https://[^"]+)"')


def contact_problems(body: str) -> list[str]:
    """What /contact is missing; [] = right. The booking link must be https and tagged as the site."""
    probs = [f"missing {_shown(m)!r}" for m in CONTACT_MUST if not _has(m, body)]
    tagged = [h for h in _BOOKING_HREF.findall(body) if "utm_source=site" in h and "utm_content=contact" in h]
    if not tagged:
        probs.append("no booking link tagged utm_source=site&utm_content=contact")
    return probs


@check("web.contact_booking", "web", kind="correctness", cost="light")
def web_contact_booking(ctx):
    """/contact answers 200 with the booking link (tagged as the site), the email link and the inquiry form."""
    origin = web_origin(ctx.t.api)
    if not origin:
        with _local_origin(ctx.note) as local:
            ctx.note("contact page served by this checkout: local next start (no public web on this target)")
            return _assert_contact(ctx, local)
    return _assert_contact(ctx, origin)


def _assert_contact(ctx, origin: str):
    code, hdrs, body, ms = _fetch(f"{origin}/contact")
    if _behind_sso(code, hdrs):
        raise Skip(f"{origin} is behind Vercel SSO for anonymous visitors ({code})")
    ctx.metric("contact_page_ms", round(ms, 1))
    if code != 200:
        raise Fail(f"GET {origin}/contact -> {code}, wanted 200")
    probs = contact_problems(body)
    if probs:
        raise Fail(f"/contact: {'; '.join(probs)}")
