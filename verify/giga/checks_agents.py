"""Platinum Agents: a hosted PI agent, end to end, as a user drives it.

One check defines an agent on the worker's scripted test model (deterministic, no model
account), starts a session, sends a message that makes the agent run bash, follows the
session's SSE stream to the end of the turn and asserts the command ran in the session's
sandbox as the unprivileged agent user. It then stops the session, reads the history back
(which wakes the sandbox on its state volume: the history must be unchanged), sends a second
turn, and deletes the session, asserting its sandbox is gone. Where agents are switched off and the target gives no
operator credential, it asserts the off contract instead: /v1/agents and /v1/sessions answer
404 exactly like a route that does not exist.

A second check forks a session: the copy has the transcript, the files and the history, goes its
own way and outlives its source; on the way it drives per-session variables, a message sent
twice under one client_id, and /start.

A third check gives an agent a model secret bound to the platform's own host, as an agent on the
platform's inference has: the egress proxy then writes that secret over the worker's own
credential on every call home, and the session must start all the same. Where the worker calls home
to an IP (the load lane, a self-hosted install on a bare address), no secret can be bound to that
host at all, so it asserts that refusal instead.
"""
import contextlib
import ipaddress
import json
import os
import time
import urllib.parse
import urllib.request
import uuid

from core import Fail, Skip, check

TEST_MODEL_FLAG = "agents.test_model_enabled"
FLAG_OPEN_S = 90          # the config refresh is ~20 s on every control-plane instance
FIRST_TURN_S = 900        # the first session on a target builds the worker image


def _operator_key(ctx):
    p = ctx.t.meta.get("admin_key_file")
    if not p or not os.path.exists(os.path.expanduser(p)):
        return None
    return open(os.path.expanduser(p)).read().strip() or None


def _set(ctx, key, flag, value):
    code, b, _ = ctx.req("PUT", f"/internal/admin/config/{flag}", {"value": value}, retry_503=False,
                         headers={"Authorization": f"Bearer {key}"})
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"PUT /internal/admin/config/{flag} {value} -> {code}: {str(b)[:160]}")
    return b.get("old")


def _grant(ctx, key, org, body):
    code, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{org}", body, retry_503=False,
                         headers={"Authorization": f"Bearer {key}"})
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {code}: {str(b)[:160]}")
    return (b.get("old") or {}) if isinstance(b.get("old"), dict) else {}


@contextlib.contextmanager
def agents_on(ctx):
    """Agents on for this check's org only (a per-org grant, not the global flag), and the test
    model on; both back to how they were after. Serial: the test model switch is global."""
    key = _operator_key(ctx)
    org = None
    old_grant = None
    old_test_model = None
    if key:
        code, me, _ = ctx.req("GET", "/v1/auth/me", retry_503=False)
        org = (me or {}).get("orgId") if code == 200 and isinstance(me, dict) else None
        if not org:
            raise Fail(f"GET /v1/auth/me -> {code}: {str(me)[:160]}")
        old_grant = _grant(ctx, key, org, {"set": {"agents": True}}).get("agents")
        old = _set(ctx, key, TEST_MODEL_FLAG, True)
        old_test_model = bool(old) if isinstance(old, bool) else False
    elif ctx.req("GET", "/v1/agents?limit=1", retry_503=False)[0] == 404:
        raise Skip("agents are off on this target and it gives no operator credential (meta.admin_key_file)")
    try:
        end = time.monotonic() + FLAG_OPEN_S
        while ctx.req("GET", "/v1/agents?limit=1", retry_503=False)[0] == 404:
            if time.monotonic() > end:
                raise Fail(f"this org's agents grant is on but /v1/agents still answers 404 after {FLAG_OPEN_S} s")
            time.sleep(2)
        yield
    finally:
        if key and org:
            if old_test_model is not True:
                _set(ctx, key, TEST_MODEL_FLAG, old_test_model)
            if isinstance(old_grant, bool):
                _grant(ctx, key, org, {"set": {"agents": old_grant}})
            else:
                _grant(ctx, key, org, {"unset": ["agents"]})


def _stream_until(ctx, sid, after, want, timeout):
    """Follows GET /v1/sessions/:id/events/stream and returns the events up to the first `want`."""
    url = f"{ctx.t.api.rstrip('/')}/v1/sessions/{sid}/events/stream?after={after}"
    # giga's own User-Agent, as ctx.req sends: the edge refuses Python's default one (403).
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {ctx.t.key}", "Accept": "text/event-stream",
                                               "User-Agent": "giga-eval/1"})
    seen = []
    deadline = time.monotonic() + timeout
    with urllib.request.urlopen(req, timeout=timeout) as r:
        if "text/event-stream" not in r.headers.get("content-type", ""):
            raise Fail(f"the event stream answered {r.headers.get('content-type')!r}, not text/event-stream")
        for raw in r:
            line = raw.decode().rstrip("\n")
            if line.startswith("data: "):
                e = json.loads(line[6:])
                seen.append(e)
                if want(e):
                    return seen
            if time.monotonic() > deadline:
                break
    raise Fail(f"no matching event within {timeout} s; saw {[e.get('type') for e in seen]}")


def _end_turn(e):
    return e.get("type") == "session.status_idle" and e.get("stop_reason", {}).get("type") in ("end_turn", "error")


@check("agents.session_roundtrip", "agents", kind="correctness", cost="heavy", serial=True)
def agents_session_roundtrip(ctx):
    """An agent's bash runs in its sandbox as the agent user, and a stopped session wakes with its history intact."""
    if not _operator_key(ctx):
        code, _, _ = ctx.req("GET", "/v1/agents?limit=1", retry_503=False)
        if code == 404:
            code2, _, _ = ctx.req("GET", "/v1/sessions?limit=1", retry_503=False)
            if code2 != 404:
                raise Fail(f"agents are off (/v1/agents 404) but /v1/sessions answers {code2}")
            ctx.note("agents are off here: asserted the off contract")
            return
    with agents_on(ctx):
        mark = uuid.uuid4().hex[:12]
        code, agent, _ = ctx.req("POST", "/v1/agents", {
            "name": f"giga-{mark}", "model": {"provider": "platinum-test", "id": "scripted"},
            "system": "giga check agent", "tools": [{"type": "agent_toolset"}],
        })
        if code != 201:
            raise Fail(f"POST /v1/agents -> {code}: {str(agent)[:200]}")
        sid = None
        try:
            t0 = time.monotonic()
            code, ses, _ = ctx.req("POST", "/v1/sessions", {"agent": agent["id"], "title": "giga"})
            if code != 201:
                raise Fail(f"POST /v1/sessions -> {code}: {str(ses)[:200]}")
            sid = ses["id"]
            # The first event waits out provisioning (up to 120 s) and answers 409
            # session_provisioning past that: retry until the worker is up.
            body = {"events": [{"type": "user.message", "content": [{"type": "text", "text": f"/bash echo giga-{mark}-$(id -un) | tee /tmp/giga-mark"}]}]}
            end = time.monotonic() + FIRST_TURN_S
            while True:
                code, sent, _ = ctx.req("POST", f"/v1/sessions/{sid}/events", body, timeout=180)
                if code == 200:
                    break
                if code != 409 or time.monotonic() > end or (isinstance(sent, dict) and sent.get("code") == "session_failed"):
                    raise Fail(f"POST /v1/sessions/{sid}/events -> {code}: {str(sent)[:300]}")
                time.sleep(5)
            events = _stream_until(ctx, sid, 0, _end_turn, FIRST_TURN_S)
            ctx.metric("first_turn_ms", [round((time.monotonic() - t0) * 1000)])
            result = next((e for e in events if e.get("type") == "agent.tool_result"), None)
            if not result or f"giga-{mark}-agent" not in json.dumps(result.get("content")):
                raise Fail(f"the bash result does not carry the mark; events: {[e.get('type') for e in events]}")
            final = [e for e in events if e.get("type") == "agent.message"]
            if not final or final[-1]["content"][0]["text"] != f"done: giga-{mark}-agent":
                raise Fail(f"the agent's last message is {final[-1] if final else None!r}")
            code, got, _ = ctx.req("GET", f"/v1/sessions/{sid}")
            if not (got or {}).get("resources", {}).get("sandbox_id"):
                raise Fail(f"the session names no sandbox: {str(got)[:200]}")

            code, history, _ = ctx.req("GET", f"/v1/sessions/{sid}/events?limit=1000")
            code, stopped, _ = ctx.req("POST", f"/v1/sessions/{sid}/stop")
            if code != 200 or stopped.get("worker_status") != "stopped":
                raise Fail(f"POST /stop -> {code}: {str(stopped)[:200]}")
            t1 = time.monotonic()
            code, again, _ = ctx.req("GET", f"/v1/sessions/{sid}/events?limit=1000", timeout=300)
            ctx.metric("wake_ms", [round((time.monotonic() - t1) * 1000)])
            if code != 200 or again["data"][: len(history["data"])] != history["data"]:
                raise Fail("the history read back after a stop differs from the one before it")

            after = again["last_seq"]
            code, _, _ = ctx.req("POST", f"/v1/sessions/{sid}/events",
                                 {"events": [{"type": "user.message", "content": [{"type": "text", "text": "still there?"}]}]}, timeout=180)
            turn2 = _stream_until(ctx, sid, after, _end_turn, 300)
            if [e for e in turn2 if e.get("type") == "agent.message"][-1]["content"][0]["text"] != "echo: still there?":
                raise Fail(f"the second turn did not answer: {[e.get('type') for e in turn2]}")
        finally:
            if sid:
                box = None
                c, got, _ = ctx.req("GET", f"/v1/sessions/{sid}")
                if c == 200:
                    box = got.get("resources", {}).get("sandbox_id")
                c, b, _ = ctx.req("DELETE", f"/v1/sessions/{sid}", timeout=180)
                if c != 204:
                    raise Fail(f"DELETE /v1/sessions/{sid} -> {c}: {str(b)[:200]}")
                if box and ctx.req("GET", f"/v1/sandboxes/{box}")[0] not in (404, 410):
                    raise Fail(f"the session sandbox {box} outlived its session")
            ctx.req("POST", f"/v1/agents/{agent['id']}/archive")


def _turn(ctx, sid, text, client_id=None):
    """Sends one message (waiting out a session that is still starting) and returns (its event, the turn's last message)."""
    msg = {"type": "user.message", "content": [{"type": "text", "text": text}]}
    if client_id:
        msg["client_id"] = client_id
    end = time.monotonic() + FIRST_TURN_S
    while True:
        code, sent, _ = ctx.req("POST", f"/v1/sessions/{sid}/events", {"events": [msg]}, timeout=180)
        if code == 200:
            break
        if code != 409 or time.monotonic() > end or (isinstance(sent, dict) and sent.get("code") == "session_failed"):
            raise Fail(f"POST /v1/sessions/{sid}/events -> {code}: {str(sent)[:300]}")
        time.sleep(5)
    ev = sent["data"][0]
    said = [e for e in _stream_until(ctx, sid, ev["seq"], _end_turn, 300) if e.get("type") == "agent.message"]
    if not said:
        raise Fail(f"the turn {text!r} ended without a message")
    return ev, said[-1]["content"][0]["text"]


@check("agents.session_fork", "agents", kind="correctness", cost="heavy", serial=True)
def agents_session_fork(ctx):
    """A fork carries the transcript, files and history, diverges, and outlives its source."""
    if not _operator_key(ctx) and ctx.req("GET", "/v1/agents?limit=1", retry_503=False)[0] == 404:
        code, _, _ = ctx.req("POST", "/v1/sessions/ses_none/fork", {}, retry_503=False)
        if code != 404:
            raise Fail(f"agents are off (/v1/agents 404) but a fork answers {code}")
        ctx.note("agents are off here: asserted the off contract")
        return
    with agents_on(ctx):
        mark = uuid.uuid4().hex[:12]
        code, agent, _ = ctx.req("POST", "/v1/agents", {"name": f"giga-fork-{mark}", "model": {"provider": "platinum-test", "id": "scripted"}})
        if code != 201:
            raise Fail(f"POST /v1/agents -> {code}: {str(agent)[:200]}")
        live = []
        try:
            code, src, _ = ctx.req("POST", "/v1/sessions", {"agent": agent["id"], "env": {"WHO": "source"}})
            if code != 201:
                raise Fail(f"POST /v1/sessions -> {code}: {str(src)[:200]}")
            live.append(src["id"])
            first, said = _turn(ctx, src["id"], f"/bash echo {mark} > note.txt; echo $WHO", client_id=f"m-{mark}")
            if said != "done: source":
                raise Fail(f"the session's own variable did not reach its command: {said!r}")
            code, again, _ = ctx.req("POST", f"/v1/sessions/{src['id']}/events", {"events": [{"type": "user.message", "client_id": f"m-{mark}", "content": [{"type": "text", "text": "again"}]}]})
            if code != 200 or again["data"][0] != first:
                raise Fail(f"a message sent again under its client_id was not answered as recorded: {code} {str(again)[:200]}")

            t0 = time.monotonic()
            code, fork, _ = ctx.req("POST", f"/v1/sessions/{src['id']}/fork", {"env": {"WHO": "fork"}}, timeout=180)
            ctx.metric("fork_ms", [round((time.monotonic() - t0) * 1000)])
            if code != 201:
                raise Fail(f"POST /fork -> {code}: {str(fork)[:300]}")
            live.append(fork["id"])
            _, said = _turn(ctx, fork["id"], "/bash echo $(cat note.txt)-$WHO; echo changed > note.txt")
            ctx.metric("fork_to_first_turn_ms", [round((time.monotonic() - t0) * 1000)])
            if said != f"done: {mark}-fork":
                raise Fail(f"the fork does not have its source's file and its own variable: {said!r}")
            _, said = _turn(ctx, src["id"], "/bash cat note.txt")
            if said != f"done: {mark}":
                raise Fail(f"the fork's write reached its source: {said!r}")
            at = fork["forked_from"]["at_seq"]
            a = ctx.req("GET", f"/v1/sessions/{src['id']}/events?limit=1000")[1]["data"][:at]
            b = ctx.req("GET", f"/v1/sessions/{fork['id']}/events?limit=1000")[1]["data"]
            if len(a) != at or b[:at] != a or b[at]["type"] != "session.forked":
                raise Fail(f"the fork's history is not its source's up to event {at}")

            code, _, _ = ctx.req("DELETE", f"/v1/sessions/{src['id']}", timeout=180)
            if code != 204:
                raise Fail(f"DELETE of the source -> {code}")
            live.remove(src["id"])
            ctx.req("POST", f"/v1/sessions/{fork['id']}/stop")
            code, up, _ = ctx.req("POST", f"/v1/sessions/{fork['id']}/start", timeout=180)
            if code != 200 or up.get("worker_status") != "ready":
                raise Fail(f"POST /start -> {code}: {str(up)[:200]}")
            _, said = _turn(ctx, fork["id"], "/bash cat note.txt")
            if said != "done: changed":
                raise Fail(f"the fork lost its files once its source was deleted and it was stopped: {said!r}")
        finally:
            for sid in live:
                c, b, _ = ctx.req("DELETE", f"/v1/sessions/{sid}", timeout=180)
                if c != 204:
                    raise Fail(f"DELETE /v1/sessions/{sid} -> {c}: {str(b)[:200]}")
            ctx.req("POST", f"/v1/agents/{agent['id']}/archive")


def is_ip_host(host):
    """Whether `host` (a URL's hostname, or meta.agents_worker_host) is an IPv4 or IPv6 literal, bracketed or not.

    A secret's allow list takes exact hostnames only: POST /v1/secrets refuses an IP and a CIDR alike
    (parseAllow in apps/api/src/api/secrets.ts, pinned by secrets.validation.test.ts), a host's lease parse
    refuses a CIDR again, and the proxy matches hostnames. So no secret can be bound to a worker that calls
    home to an IP, and the proxy can never write one over that worker's credential. (The lane's worker calls
    home over plain HTTP on :3000, which never reaches the proxy anyway: only :80 and :443 are redirected.)
    """
    h = (host or "").strip()
    if h.startswith("[") and h.endswith("]"):
        h = h[1:-1]
    try:
        ipaddress.ip_address(h)
    except ValueError:
        return False
    return True


@check("agents.secret_on_own_host", "agents", kind="correctness", cost="heavy", serial=True)
def agents_secret_on_own_host(ctx):
    """A session starts and answers when its model secret is bound to the host its worker calls home to."""
    if not _operator_key(ctx) and ctx.req("GET", "/v1/agents?limit=1", retry_503=False)[0] == 404:
        ctx.note("agents are off here: agents.session_roundtrip asserts the off contract")
        return
    with agents_on(ctx):
        mark = uuid.uuid4().hex[:12]
        host = ctx.t.meta.get("agents_worker_host") or urllib.parse.urlparse(ctx.t.api).hostname
        if not host:
            raise Fail(f"no host to bind the secret to: meta.agents_worker_host is unset and {ctx.t.api!r} names none")
        code, sec, _ = ctx.req("POST", "/v1/secrets", {
            "name": f"giga-own-host-{mark}", "value": f"Bearer giga-{mark}", "allow": [host], "headers": ["authorization"]})
        refusal = str(sec.get("error", "")) if isinstance(sec, dict) else str(sec)
        if is_ip_host(host) and code == 400 and isinstance(sec, dict) and sec.get("code") == "bad_request" and host in refusal:
            # The refusal is the contract here, asserted rather than assumed. Should the platform ever bind a
            # secret to an IP (201), the session below runs against it as on a named host.
            ctx.note(f"the worker calls home to the IP {host}: POST /v1/secrets refuses an IP in allow (400), "
                     "so no secret can be written over its credential here")
            return
        if code not in (200, 201):
            raise Fail(f"POST /v1/secrets -> {code}: {str(sec)[:160]}")
        agent = sid = None
        try:
            code, agent, _ = ctx.req("POST", "/v1/agents", {
                "name": f"giga-own-host-{mark}", "model": {"provider": "platinum-test", "id": "scripted"}, "model_secret": sec["name"]})
            if code != 201:
                raise Fail(f"POST /v1/agents -> {code}: {str(agent)[:200]}")
            code, ses, _ = ctx.req("POST", "/v1/sessions", {"agent": agent["id"]})
            if code != 201:
                raise Fail(f"POST /v1/sessions -> {code}: {str(ses)[:200]}")
            sid = ses["id"]
            _, said = _turn(ctx, sid, f"/bash echo {mark}")
            if said != f"done: {mark}":
                raise Fail(f"the turn answered {said!r}")
        finally:
            if sid:
                c, b, _ = ctx.req("DELETE", f"/v1/sessions/{sid}", timeout=180)
                if c != 204:
                    raise Fail(f"DELETE /v1/sessions/{sid} -> {c}: {str(b)[:200]}")
            if agent and agent.get("id"):
                ctx.req("POST", f"/v1/agents/{agent['id']}/archive")
            ctx.req("DELETE", f"/v1/secrets/{sec['id']}")
