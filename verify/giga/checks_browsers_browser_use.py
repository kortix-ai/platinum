"""browser-use 1.0 on a Platinum browser, through the SDK's adapter (packages/sdk-py/platinum/browser_use.py).

The flow (browsers_browser_use_flow.py) makes four browsers with PlatinumBrowser. On each, a browser-use 1.0 Agent on
a scripted model (no LLM) connects over the minted CDP URL and opens https://example.com with browser-use's own helpers.
- Two deliver the page's title. One exits with on_exit="delete" and must then read as deleted; the other with
  on_exit="pause" and must read as paused (the flow deletes it after).
- Two start from a saved profile the flow creates, so the adapter's default makes them restricted: the API's create
  answer must say cdp_access "restricted", and the agent's cdp("Network.getAllCookies") must get the restricted filter's
  own refusal (CDP error -32601, "... is refused: ..."), not any error. The first sets
  a cookie with document.cookie and exits with save_profile=True; the profile must then hold it, and the second browser,
  from the same profile, must read it back.
No CDP URL may appear in the flow's output.

browser-use pins every dependency exactly, so it lives in its own venv, apart from /opt/giga-sdk/py:
    python3 -m venv /opt/giga-sdk/browser-use
    /opt/giga-sdk/browser-use/bin/pip install --require-hashes -r verify/giga/requirements-browser-use.txt
(regenerate: printf "browser-use==<v>\nhttpx>=0.25\n" | uv pip compile - --python-version 3.12
--python-platform x86_64-manylinux_2_28 --generate-hashes --no-header -o requirements-browser-use.txt; the version
is the one packages/sdk-py/pyproject.toml's browser-use extra pins). GIGA_BROWSER_USE_PY overrides the interpreter. The
flow runs under it with THIS checkout's packages/sdk-py first on sys.path, so it tests the adapter in this tree, not a
released one. A missing venv Skips.
"""
from __future__ import annotations

import contextlib
import json
import os
import re
import subprocess

from checks_browsers import browsers_on, failure_metric
from core import Fail, Skip, check

HERE = os.path.dirname(os.path.abspath(__file__))
SDK_PY = os.path.normpath(os.path.join(HERE, "..", "..", "packages", "sdk-py"))
FLOW = os.path.join(HERE, "browsers_browser_use_flow.py")
TITLE = "Example Domain"
FLOW_TIMEOUT_S = 900
# A CDP URL carries its credential in the query (wss://...?t=<token>); none may reach the output.
_CDP_TOKEN = re.compile(r"[?&]t=[A-Za-z0-9._~%-]{8,}")
# The restricted guest filter's own answer to a method it does not allow (apps/api/src/browsers/guest/cdp-filter.cjs):
# CDP error -32601, "<method> is refused: ...". A NameError in the cell or a dropped daemon connection says neither.
_FILTER_REFUSAL = re.compile(r"-32601|\bis refused:")


def filter_refused(all_cookies: object) -> bool:
    """Whether the flow's record of cdp("Network.getAllCookies") is the restricted filter refusing it."""
    s = str(all_cookies or "")
    return s.startswith("raised ") and bool(_FILTER_REFUSAL.search(s))


def browser_use_python() -> str:
    return os.environ.get("GIGA_BROWSER_USE_PY", "/opt/giga-sdk/browser-use/bin/python")


def parse_flow(stdout: str) -> tuple[list[tuple[str, str]], dict | None]:
    """((browser id, sandbox id) the flow created, its RESULT object or None)."""
    created, result = [], None
    for line in stdout.splitlines():
        if line.startswith("CREATED "):
            parts = line.split()
            created.append((parts[1], parts[2] if len(parts) > 2 else "-"))
        elif line.startswith("RESULT "):
            result = json.loads(line[len("RESULT "):])
    return created, result


def parse_profiles(stdout: str) -> list[str]:
    """The saved profiles the flow created (`PROFILE <id>` lines)."""
    return [line.split()[1] for line in stdout.splitlines() if line.startswith("PROFILE ") and len(line.split()) > 1]


GONE = ("deleted", "not_found")
# kind -> what the API must show after the adapter's exit
RUNS = (("delete", GONE), ("pause", ("paused",)), ("profile-save", GONE), ("profile-load", GONE))


def flow_errors(r: dict, output: str) -> list[str]:
    """What the flow observed that a correct adapter would not."""
    errs = []
    runs = {x.get("kind") or x.get("on_exit"): x for x in r.get("runs") or []}
    for kind, want in RUNS:
        x = runs.get(kind)
        if not x:
            errs.append(f"{kind}: no run recorded")
            continue
        if not x.get("is_browser_use_browser"):
            errs.append(f"{kind}: the adapter did not return a browser_use.Browser on a CDP URL")
        if x.get("title") != TITLE:
            errs.append(f"{kind}: the agent delivered {x.get('title')!r}, not {TITLE!r} "
                        f"(cell output {str(x.get('cell_output'))[:120]!r}, errors {x.get('errors')})")
        if x.get("status_after_exit") not in want:
            errs.append(f"{kind}: after the exit the API shows {x.get('status_after_exit')!r}, want {' or '.join(want)}")
        if kind == "pause" and x.get("status_after_cleanup") not in GONE:
            errs.append(f"the paused browser was not deleted at the end: {x.get('status_after_cleanup')!r}")
        if kind.startswith("profile-"):
            if x.get("cdp_access") != "restricted":
                errs.append(f"{kind}: a browser from a saved profile was created with cdp_access {x.get('cdp_access')!r}, "
                            "not 'restricted'")
            if not filter_refused(x.get("all_cookies")):
                errs.append(f"{kind}: cdp('Network.getAllCookies') was not refused by the restricted filter "
                            f"(-32601, 'is refused:'): {str(x.get('all_cookies'))[:160]!r}")
    p = r.get("profile") or {}
    if "profile-save" in runs:
        if not p.get("saved") or not p.get("cookie_count_after_save"):
            errs.append(f"save_profile=True left the profile without the run's cookies: saved {p.get('saved')!r}, "
                        f"cookie_count {p.get('cookie_count_after_save')!r}")
        if "profile-load" in runs and not p.get("cookie_read_back"):
            errs.append(f"the browser from the saved profile did not read back the cookie the first run set: "
                        f"{str(runs['profile-load'].get('cookie'))[:120]!r}")
        if not p.get("deleted"):
            errs.append("the flow's saved profile was not deleted at the end")
    if _CDP_TOKEN.search(output):
        errs.append("a CDP URL with its token appeared in the flow's output")
    return errs


@check("browsers.browser_use_adapter", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_browser_use_adapter(ctx):
    """PlatinumBrowser creates a browser, a browser-use 1.0 Agent (scripted model) opens example.com on it over CDP and
    reads the title, and the exit deletes or pauses it as asked. From a saved profile the browser is restricted, refuses
    the agent's Network.getAllCookies, and save_profile round-trips a cookie into the next browser."""
    py = browser_use_python()
    if not os.path.exists(py):
        raise Skip(f"no browser-use venv at {py} (see this module's docstring)")
    with browsers_on(ctx), failure_metric(ctx):
        ctx.reserve(2)
        env = {**os.environ, "GIGA_SDK_PY": SDK_PY, "GIGA_API": ctx.t.api, "GIGA_KEY": ctx.t.key, "GIGA_RUN": ctx.run_id}
        created: list[tuple[str, str]] = []
        profiles: list[str] = []
        try:
            try:
                p = subprocess.run([py, "-I", FLOW], env=env, capture_output=True, text=True, timeout=FLOW_TIMEOUT_S)
            except subprocess.TimeoutExpired as e:
                partial = e.stdout.decode() if isinstance(e.stdout, bytes) else (e.stdout or "")
                created, _ = parse_flow(partial)
                profiles = parse_profiles(partial)
                raise Fail(f"the browser-use flow ran past {FLOW_TIMEOUT_S} s")
            created, result = parse_flow(p.stdout)
            profiles = parse_profiles(p.stdout)
            if p.returncode != 0 or result is None:
                tail = (p.stderr or p.stdout).strip().splitlines()[-3:]
                raise Fail(f"browser-use flow exit {p.returncode}: {_CDP_TOKEN.sub('?t=<redacted>', ' | '.join(tail))[:400]}")
            for x in result.get("runs") or []:
                ctx.time("browser_use_create_ms", x.get("create_ms", 0))
                ctx.time("browser_use_cdp_ready_ms", x.get("cdp_ready_ms", 0))
                ctx.time("browser_use_agent_ms", x.get("agent_ms", 0))
            ctx.metric("titles", [x.get("title") for x in result.get("runs") or []])
            ctx.metric("status_after_exit", {x.get("kind") or x.get("on_exit"): x.get("status_after_exit") for x in result.get("runs") or []})
            ctx.metric("cdp_access", {x.get("kind"): x.get("cdp_access") for x in result.get("runs") or []})
            ctx.metric("all_cookies", {x.get("kind"): x.get("all_cookies") for x in result.get("runs") or [] if x.get("all_cookies")})
            ctx.metric("profile", {k: v for k, v in (result.get("profile") or {}).items() if k != "id"})
            errs = flow_errors(result, p.stdout + p.stderr)
            if errs:
                raise Fail("; ".join(errs))
            ctx.note(f"{len(created)} browsers; titles {ctx.metrics['titles']}; after exit {ctx.metrics['status_after_exit']}")
        finally:
            for bid, sid in created:
                if sid != "-":
                    ctx.adopt(sid)  # giga deletes the backing sandbox too
                with contextlib.suppress(Exception):
                    code, _, _ = ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120, retry_503=False)
                    if code not in (200, 404):
                        ctx.note(f"cleanup DELETE /v1/browsers/{bid} -> {code}")
            for pid in profiles:
                with contextlib.suppress(Exception):
                    code, _, _ = ctx.req("DELETE", f"/v1/browsers/profiles/{pid}", timeout=60, retry_503=False)
                    if code not in (200, 204, 404):
                        ctx.note(f"cleanup DELETE /v1/browsers/profiles/{pid} -> {code}")
