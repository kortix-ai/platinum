"""agent-browser (npm agent-browser, vercel-labs) against Platinum browsers, driven the way an agent drives it.

Kortix agents drive browsers with the agent-browser CLI pointed at a Platinum browser's CDP URL
(`agent-browser connect <cdp_url>`). This check creates a full-CDP and a restricted-CDP browser and runs the CLI's
core commands on each: navigation, the accessibility snapshot and its refs, click/fill/type/press/select/check,
hover, scroll, waits, screenshots (full page too), PDF, get text/html/value/attr, eval, tabs, frames, network
routes and the request log, cookies, web storage, dialogs, console, an upload, state save and a reconnect. Each
answer is checked for what a user would see. In a restricted browser, reading cookies (cookies get, state save) and
uploads by path must be refused with the documented error, and everything else must work.

An upload names a path on the browser's own machine: the check writes the file there first (as the docs say), at
the same path as the runner's copy, and the page must read its real size. A browser whose org has
flags.browser_agent_compat also refuses an upload of a path that is only on the runner (otherwise Chromium sets a
0-byte file and answers success; that size is a metric).

It also measures a click on a tab that is not in front (another session opened a tab and brought it to the front;
the driving session is pinned to its tab with --pin-tab, or agent-browser would follow the new tab). Chromium holds
a mouse move for such a tab until its 5 s fallback; a browser whose org has flags.browser_agent_compat puts the page
in front at the client's first input (guest/cdp-proxy.cjs AGENT_COMPAT). The time is a metric always, and asserted
under 2 s only when the browser's env names the flag.

The first connect after the create is a metric; without agent compat it is retried once (agent-browser's connect
deadline is 5 s and a restored browser's create answers before Chromium does), with it it must work at once.

It tests the npm release, not this tree. Pinned exactly, provisioned once per release:
    mkdir -p /opt/giga-sdk/agent-browser && cd /opt/giga-sdk/agent-browser && npm i --no-save agent-browser@0.45.0
GIGA_AGENT_BROWSER overrides the CLI's path. A missing CLI Skips. The CLI keeps its daemon sockets and state in a
private temp directory (HOME and AGENT_BROWSER_SOCKET_DIR), never the runner's own.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import tempfile
import time

from checks_browsers import _resolves, browsers_on, failure_metric
from core import Fail, Skip, check

PIN = "0.45.0"
# The lab page, written into https://example.com/ (a public origin, so cookies and storage work in either mode).
LAB = ("<h1 id=title>giga lab</h1><form id=f onsubmit=\"event.preventDefault();out.textContent='submitted:'+nm.value+':'+co.value+':'+ag.checked\">"
       "<label for=nm>Name</label><input id=nm><label for=co>Color</label><select id=co><option value=red>Red</option>"
       "<option value=green>Green</option></select><label><input type=checkbox id=ag> Agree</label>"
       "<button id=sb type=submit>Submit</button></form><div id=out data-kind=result>none</div>"
       "<div id=hv style='width:200px;height:40px' onmouseenter=\"hvo.textContent='hovered'\">hover</div><div id=hvo>no</div>"
       "<input id=ky onkeydown=\"if(event.key==='Enter')kyo.textContent='enter:'+this.value\"><div id=kyo>no</div>"
       "<button id=cf onclick=\"dl.textContent='confirm:'+confirm('sure?')\">Confirm</button><div id=dl>no</div>"
       "<button id=fb onclick=\"fetch('/giga-api').then(r=>r.json()).then(j=>fo.textContent='fetched:'+j.v).catch(e=>fo.textContent='failed')\">Fetch</button>"
       "<div id=fo>no</div><input type=file id=up onchange=\"upo.textContent='file:'+this.files[0].name+':'+this.files[0].size\"><div id=upo>no</div>"
       "<iframe id=fr srcdoc=\"<p id=fp>in-frame</p>\"></iframe><div style='height:3000px'></div><div id=bottom>bottom</div>")
WRITE_LAB = f"document.title='giga lab'; document.body.innerHTML={json.dumps(LAB)}; 'ok'"
REFUSED = 'cdp_access "restricted"'
# A click on a tab behind another, with input focus on: Chromium's own hold is 5 s.
BEHIND_MAX_MS = 2000
# What the upload step sends: written on the runner and, at the same path, on the browser's machine.
UPLOAD = "giga-upload-body\n"
# What a browser with flags.browser_agent_compat answers an upload of a path it does not have.
NOT_THERE = "is not a file on the browser's machine"


def cli_path() -> str:
    return os.environ.get("GIGA_AGENT_BROWSER") or "/opt/giga-sdk/agent-browser/node_modules/.bin/agent-browser"


def plan(restricted: bool) -> list[tuple[str, list[str], str | None]]:
    """(label, CLI args, expected substring of stdout or None) for one browser, in order. In a restricted browser
    the steps that read the cookie jar expect the refusal (label ends with ' refused')."""
    p: list[tuple[str, list[str], str | None]] = [
        ("tab new", ["tab", "new"], None),
        ("open", ["open", "https://example.com/"], "Example Domain"),
        ("wait --load", ["wait", "--load", "load"], None),
        ("eval (write the lab)", ["eval", WRITE_LAB], "ok"),
        ("get title", ["get", "title"], "giga lab"),
        ("snapshot -i", ["snapshot", "-i"], "[ref=e"),
        ("fill @ref", ["fill", "@NAME", "giga"], None),
        ("select", ["select", "#co", "green"], None),
        ("check", ["check", "#ag"], None),
        ("is checked", ["is", "checked", "#ag"], "true"),
        ("click @ref", ["click", "@SUBMIT"], None),
        ("get text", ["get", "text", "#out"], "submitted:giga:green:true"),
        ("get value", ["get", "value", "#nm"], "giga"),
        ("get attr", ["get", "attr", "#out", "data-kind"], "result"),
        ("get html", ["get", "html", "#out"], "submitted"),
        ("type + press Enter", ["type", "#ky", "k1"], None),
        ("press", ["press", "Enter"], None),
        ("key result", ["get", "text", "#kyo"], "enter:k1"),
        ("hover", ["hover", "#hv"], None),
        ("hover result", ["get", "text", "#hvo"], "hovered"),
        ("scroll", ["scroll", "down", "800"], None),
        ("scrollintoview", ["scrollintoview", "#bottom"], None),
        ("wait --text", ["wait", "--text", "bottom"], None),
        ("eval", ["eval", "1+2"], "3"),
        ("screenshot", ["screenshot", "@DIR/s.png"], None),
        ("screenshot --full", ["screenshot", "--full", "@DIR/f.png"], None),
        ("pdf", ["pdf", "@DIR/p.pdf"], None),
        ("frame", ["frame", "#fr"], None),
        ("frame text", ["get", "text", "#fp"], "in-frame"),
        ("frame main", ["frame", "main"], None),
        ("network route", ["network", "route", "**/giga-api", "--body", '{"v":"mocked"}'], None),
        ("fetch (routed)", ["click", "#fb"], None),
        ("routed result", ["wait", "--text", "fetched:mocked"], None),
        ("network unroute", ["network", "unroute"], None),
        ("network requests", ["network", "requests", "--filter", "giga-api"], "giga-api"),
        ("confirm dialog", ["click", "#cf"], None),
        ("dialog accept", ["dialog", "accept"], None),
        ("dialog result", ["get", "text", "#dl"], "confirm:true"),
        ("console", ["console"], None),
        ("cookies set", ["cookies", "set", "giga", "v1"], None),
        ("cookie in page", ["eval", "document.cookie"], "giga=v1"),
        ("storage set", ["storage", "local", "set", "gk", "gv"], None),
        ("storage get", ["storage", "local", "get", "gk"], "gv"),
        ("tab list", ["tab", "list"], "example.com"),
    ]
    if restricted:
        p += [("upload refused", ["upload", "#up", "@DIR/up.txt"], REFUSED),
              ("cookies get refused", ["cookies", "get"], REFUSED), ("state save refused", ["state", "save", "@DIR/st.json"], REFUSED)]
    else:
        p += [("upload", ["upload", "#up", "@DIR/up.txt"], None), ("upload result", ["get", "text", "#upo"], f"file:up.txt:{len(UPLOAD)}"),
              ("cookies get", ["cookies", "get"], "giga"), ("state save", ["state", "save", "@DIR/st.json"], None)]
    return p


def refs(snapshot: str) -> dict[str, str]:
    """The refs the plan names, read from `snapshot -i`."""
    out = {}
    for key, pat in (("@NAME", r'textbox "Name"[^\n]*\[ref=(e\d+)\]'), ("@SUBMIT", r'button "Submit"[^\n]*\[ref=(e\d+)\]')):
        m = re.search(pat, snapshot)
        if m:
            out[key] = "@" + m.group(1)
    return out


def judge(label: str, expect: str | None, rc: int, out: str, err: str) -> str | None:
    """Why a step's answer is wrong, or None. A refused step must fail with the refusal in its output."""
    text = f"{out}\n{err}"
    if label.endswith(" refused"):
        return None if rc != 0 and REFUSED in text else f"{label}: wanted the restricted refusal, got rc={rc} {text.strip()[:160]!r}"
    if rc != 0:
        return f"{label}: exit {rc}: {text.strip()[:200]!r}"
    if expect is not None and expect not in out:
        return f"{label}: wanted {expect!r} in {out.strip()[:200]!r}"
    return None


class _Cli:
    """The CLI with a private HOME and socket directory; the CDP URL never appears in what it records."""

    def __init__(self, path: str, home: str):
        self.path = path
        self.env = {**os.environ, "HOME": home, "AGENT_BROWSER_SOCKET_DIR": os.path.join(home, "s"),
                    "AGENT_BROWSER_NO_VERSION_CHECK": "1"}
        os.makedirs(self.env["AGENT_BROWSER_SOCKET_DIR"], mode=0o700, exist_ok=True)

    def run(self, session: str, args: list[str], timeout=90) -> tuple[int, str, str, int]:
        t0 = time.monotonic()
        try:
            p = subprocess.run([self.path, "--session", session, *args], env=self.env, capture_output=True, text=True, timeout=timeout)
            rc, out, err = p.returncode, p.stdout, p.stderr
        except subprocess.TimeoutExpired:
            rc, out, err = 124, "", f"timed out after {timeout} s"
        scrub = lambda s: re.sub(r"([?&]t=)[^&\s\"']+", r"\1…", s or "")  # noqa: E731
        return rc, scrub(out), scrub(err), int((time.monotonic() - t0) * 1000)


def _create(ctx, extra: dict) -> dict:
    """A running browser (managed US proxy when the target has it, else none): the create's answer."""
    ctx.reserve()
    name = f"giga-ab-{os.urandom(4).hex()}"
    for proxy in ({"proxy": {"type": "managed", "country": "US"}}, {}):
        code, made, _ = ctx.req("POST", "/v1/browsers", {"name": name, **proxy, **extra}, timeout=240, retry_503=False)
        if code == 503 and isinstance(made, dict) and made.get("code") == "browser_template_unavailable":
            raise Skip("the browser template is not built on this target")
        if proxy and code in (400, 402, 403, 503) and "proxy" in json.dumps(made).lower():
            ctx.note(f"managed proxy refused on this target ({code}); the browser runs without one")
            continue
        sid = made.get("sandbox_id") if isinstance(made, dict) else None
        if sid:
            ctx.adopt(sid)
        if code != 201 or not isinstance(made, dict) or made.get("status") != "running" or not sid:
            raise Fail(f"create {extra} -> {code}: {str(made.get('code') if isinstance(made, dict) else made)[:160]}")
        ctx.metric(f"proxy_{extra.get('cdp_access', 'full')}", "managed" if proxy else "none")
        return made
    raise Fail("unreachable")


def _drive(ctx, cli: _Cli, made: dict, mode: str, art: str) -> list[str]:
    """Every plan step on one browser: the errors."""
    url = made.get("cdp_url") or ""
    if not url.startswith("wss://"):
        raise Fail(f"create returned cdp_url={url[:16]!r}")
    if not _resolves(url):
        raise Skip("the browser's preview host does not resolve from this runner")
    s = f"g{mode[:1]}{os.urandom(2).hex()}"
    errs = []
    compat = _agent_compat(ctx, made)
    rc, out, err, ms = cli.run(s, ["--pin-tab", "connect", url])
    # agent-browser gives up on a connect after 5 s. Without agent compat a restored browser's create answers
    # before Chromium does, and the first upgrade can wait longer than that (the docs say: connect again).
    ctx.metric(f"ab_{mode}_first_connect", "ok" if rc == 0 else "timed out" if "timed out" in err + out else f"exit {rc}")
    if rc != 0 and not compat:
        rc, out, err, ms = cli.run(s, ["--pin-tab", "connect", url])
    if rc != 0:
        raise Fail(f"{mode}: agent-browser connect -> exit {rc}: {(err or out).strip()[:200]}")
    ctx.time(f"ab_{mode}_connect", ms)
    with open(os.path.join(art, "up.txt"), "w") as f:
        f.write(UPLOAD)
    if mode != "restricted":
        # The browser's machine gets the same file at the same path (agent-browser checks the runner's copy, Chromium reads this one).
        ctx.exec(made["sandbox_id"], f"mkdir -p {art} && printf %s {json.dumps(UPLOAD)} > {art}/up.txt")
    names = {}
    for label, args, expect in plan(mode == "restricted"):
        args = [names.get(a, a).replace("@DIR", art) for a in args]
        rc, out, err, ms = cli.run(s, args)
        if label == "snapshot -i":
            names = refs(out)
        if label in ("click @ref", "snapshot -i", "screenshot", "get text"):
            ctx.time(f"ab_{mode}_{label.split()[0]}", ms)
        why = judge(label, expect, rc, out, err)
        if why:
            errs.append(f"{mode}: {why}")
    for f in ("s.png", "f.png", "p.pdf"):
        if not os.path.isfile(os.path.join(art, f)) or os.path.getsize(os.path.join(art, f)) < 200:
            errs.append(f"{mode}: {f} was not written")
    if mode != "restricted":
        # A path only the runner has: refused with the way to put it there when the flag is on, else a 0-byte file.
        only_here = os.path.join(art, "only-here.txt")
        with open(only_here, "w") as f:
            f.write(UPLOAD)
        rc, out, err, _ = cli.run(s, ["upload", "#up", only_here])
        _, size, _, _ = cli.run(s, ["get", "text", "#upo"])
        ctx.metric(f"ab_{mode}_upload_missing_path", "refused" if rc != 0 else size.strip())
        if compat and (rc == 0 or NOT_THERE not in out + err):
            errs.append(f"{mode}: agent compat is on, yet an upload of a path the browser does not have answered rc={rc} {(out or err).strip()[:160]!r}")
    # Disconnect and attach again: the page is still there.
    cli.run(s, ["close"])
    rc, out, err, _ = cli.run(s, ["--pin-tab", "connect", url])
    rc2, out2, _, _ = cli.run(s, ["eval", "document.title"])
    if rc or rc2 or "giga lab" not in out2:
        errs.append(f"{mode}: after close and connect again, wanted the lab page, got {out2.strip()[:120]!r} {err.strip()[:120]!r}")
    # A second session opens a tab and brings it to the front; the first session's lab tab is now behind it.
    b = f"h{mode[:1]}{os.urandom(2).hex()}"
    cli.run(b, ["connect", url])
    cli.run(b, ["tab", "new", "--label", "front", "about:blank"])
    cli.run(b, ["tab", "front"])
    _, hidden, _, _ = cli.run(s, ["eval", "document.visibilityState"])
    rc, out, err, ms = cli.run(s, ["click", "#title"], timeout=60)
    ctx.metric(f"ab_{mode}_behind_tab_click_ms", ms)
    ctx.metric(f"ab_{mode}_behind_tab_visibility", hidden.strip().strip('"'))
    if rc != 0:
        errs.append(f"{mode}: a click on the tab behind -> exit {rc}: {(err or out).strip()[:160]}")
    elif compat and ms > BEHIND_MAX_MS:
        errs.append(f"{mode}: input focus is on, yet a click on a tab behind another took {ms} ms (want under {BEHIND_MAX_MS})")
    for x in (b, s):
        cli.run(x, ["close"])
    return errs


def _agent_compat(ctx, made) -> bool:
    out = ctx.exec(made["sandbox_id"], "grep -c '^PT_BROWSER_AGENT_COMPAT=1' /etc/pt-env 2>/dev/null; true", check_rc=False)[0]
    return out.strip() not in ("", "0")


@check("compat.agent_browser", "compat", kind="correctness", cost="heavy", serial=True)
def agent_browser_compat(ctx):
    """agent-browser's core commands against a full-CDP and a restricted-CDP browser: each answers what a user expects;
    a restricted browser refuses only cookie reads and uploads by path; both browsers are deleted."""
    cli_bin = cli_path()
    if not os.path.isfile(cli_bin):
        raise Skip(f"no agent-browser at {cli_bin} (see this module's docstring)")
    if not shutil.which("node") and cli_bin.endswith(".js"):
        raise Skip("no node on PATH for the agent-browser launcher")
    with browsers_on(ctx), failure_metric(ctx), tempfile.TemporaryDirectory(prefix="giga-ab-") as home:
        cli = _Cli(cli_bin, home)
        made, errs = [], []
        try:
            for mode, extra in (("full", {}), ("restricted", {"cdp_access": "restricted"})):
                made.append(_create(ctx, extra))
                art = os.path.join(home, mode)
                os.makedirs(art)
                errs += _drive(ctx, cli, made[-1], mode, art)
        finally:
            for m in made:
                code, b, _ = ctx.req("DELETE", f"/v1/browsers/{m['id']}", timeout=120)
                if code not in (200, 404):
                    errs.append(f"delete -> {code}: {str(b)[:160]}")
        if errs:
            raise Fail("; ".join(errs)[:1500])
        ctx.note(f"agent-browser {PIN}: {len(plan(False))} steps on full CDP and {len(plan(True))} on restricted, all as expected")
