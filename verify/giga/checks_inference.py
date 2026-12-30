"""Inference: a prototype model registered live (app_config inference.prototype_models), with no deploy.

A sandbox plays the GPU box: a stdlib OpenAI-compatible server behind a public preview URL that answers
with a per-run mark and logs what reached it. The check registers it as a prototype, proves the router
serves the model from that box, that the model is private (an ungranted org gets 404 and does not see it
listed), that a grant opens it, and that removing the entry takes it away again, then restores the
config and the org's grants exactly as it found them. Needs the target's operator credential
(meta.admin_key_file): registration is an admin write.

Where the runner has a shell on the control-plane box (a local CP, the bench, the load lane: meta.cp_ssh) the box
runs there on 127.0.0.1 instead (see _box for why); every assertion is the same.

  inference.kimi_k31_pro_served    Kimi K3.1 Pro is gone: not listed (nor its abliterated twin), and a
                                   completion for it is not served under its id. The id is kept so a lane
                                   running an older main's checks still finds it.
  inference.ergo_served            with the run's key: /v1/inference/models lists ergo-1.0, not first,
                                   (1,000,000 context, text input only, efforts low/medium/high/xhigh/max,
                                   $1.50 / $0.04 / $3.75 per 1M) and no Kimi K3.1 Pro or its abliterated twin, and one tiny
                                   completion answers 200 under the public id with a positive
                                   usage.cost, served by Morph (morph-ergo). One completion of at most
                                   256 output tokens: under $0.01 a run.
  inference.ergo_fallback          with the run's org granted Ergo's second vendor (limits.org_overrides[org].inferenceErgoFallback,
                                   put back after): a plain and a streamed completion answer under ergo-1.0. Where
                                   Morph refuses this target's key, as Development's does, only the second vendor can answer.
"""
import base64
import contextlib
import json
import os
import re
import shlex
import time

import chaos
import gutil as g
from core import Fail, Skip, check

KEY = "inference.prototype_models"
PORT = 8190
BOX_MODEL = "giga-box"
SETTLE_S = 25     # app_config refreshes every 20 s on every control-plane node (config.ts REFRESH_MS)
SERVED_S = 90     # first answer from the box after the write: one refresh, plus the preview route warming

BOX = r'''
import http.server, json, sys, time
MARK, LOG = sys.argv[1], (sys.argv[3] if len(sys.argv) > 3 else "/tmp/giga-box.jsonl")
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        self._json(200, {"object": "list", "data": [{"id": "giga-box", "object": "model"}]})
    def do_POST(self):
        n = int(self.headers.get("content-length") or 0)
        try: body = json.loads(self.rfile.read(n) or b"{}")
        except ValueError: body = {}
        with open(LOG, "a") as f:
            f.write(json.dumps({"path": self.path, "model": body.get("model"), "stream": bool(body.get("stream")),
                                "auth": bool(self.headers.get("authorization"))}) + "\n")
        if not self.path.endswith("/chat/completions"):
            return self._json(404, {"error": {"message": "not found"}})
        if "giga-424" in json.dumps(body.get("messages")):
            return self._json(424, {"error": {"message": "a dependency of the box failed", "code": 424}})
        usage = {"prompt_tokens": 9, "completion_tokens": 2, "total_tokens": 11}
        if body.get("stream"):
            self.send_response(200)
            self.send_header("content-type", "text/event-stream")
            self.end_headers()
            for d in ({"role": "assistant", "content": "giga-box:" + MARK}, {}):
                c = {"id": "c1", "object": "chat.completion.chunk", "created": int(time.time()), "model": body.get("model"),
                     "choices": [{"index": 0, "delta": d, "finish_reason": None if d else "stop"}]}
                self.wfile.write(b"data: " + json.dumps(c).encode() + b"\n\n")
            u = {"id": "c1", "object": "chat.completion.chunk", "model": body.get("model"), "choices": [], "usage": usage}
            self.wfile.write(b"data: " + json.dumps(u).encode() + b"\n\ndata: [DONE]\n\n")
            return
        self._json(200, {"id": "c1", "object": "chat.completion", "created": int(time.time()), "model": body.get("model"),
                         "choices": [{"index": 0, "message": {"role": "assistant", "content": "giga-box:" + MARK},
                                      "finish_reason": "stop"}], "usage": usage})
    def _json(self, code, obj):
        b = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)
http.server.ThreadingHTTPServer(("0.0.0.0", int(sys.argv[2])), H).serve_forever()
'''


def _operator_key(ctx):
    """The target's operator credential (meta.admin_key_file), read, never printed; None without one."""
    p = ctx.t.meta.get("admin_key_file")
    if not p or not os.path.exists(os.path.expanduser(p)):
        return None
    return open(os.path.expanduser(p)).read().strip() or None


def _as(key):
    return {"Authorization": f"Bearer {key}"}


def _config_value(ctx, admin, key):
    """A config key's effective value from the admin config list; Fail when this API has no such key."""
    code, b, _ = ctx.req("GET", "/internal/admin/config.json", retry_503=False, headers=_as(admin))
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET /internal/admin/config.json -> {code}: {str(b)[:160]}")
    row = next((r for r in b.get("config") or [] if isinstance(r, dict) and r.get("key") == key), None)
    if row is None:
        raise Fail(f"{key} is not a config key on this API")
    return row.get("value")


def _protos(ctx, admin):
    """The stored prototype list (Fails on an API without inference.prototype_models)."""
    v = _config_value(ctx, admin, KEY)
    return v if isinstance(v, list) else []


def _put_protos(ctx, admin, value):
    code, b, _ = ctx.req("PUT", f"/internal/admin/config/{KEY}", {"value": value}, retry_503=False, headers=_as(admin))
    if code != 200:
        raise Fail(f"PUT /internal/admin/config/{KEY} -> {code}: {str(b)[:200]}")


def _grant(ctx, admin, org, body):
    code, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{org}", body, retry_503=False, headers=_as(admin))
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {code}: {str(b)[:200]}")
    return b


def _chat(ctx, model, headers=None):
    """(status, body) of a one-line chat completion; a 429 is retried, a 503 is shown."""
    code, b, _ = ctx.req("POST", "/v1/inference/chat/completions", {"model": model, "messages": [{"role": "user", "content": "Say ok."}],
                         "max_tokens": 16}, timeout=60, retry_503=False, headers=headers)
    return code, b


def _content(b):
    try:
        return b["choices"][0]["message"]["content"]
    except (KeyError, IndexError, TypeError):
        return None


def _listed(ctx, model, headers=None):
    code, b, _ = ctx.req("GET", "/v1/inference/models", retry_503=False, headers=headers)
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET /v1/inference/models -> {code}: {str(b)[:160]}")
    return next((m for m in b.get("data") or [] if isinstance(m, dict) and m.get("id") == model), None)


def _parse_log(text):
    rows = []
    for line in text.splitlines():
        try:
            rows.append(json.loads(line))
        except ValueError:
            pass
    return rows


@contextlib.contextmanager
def _box(ctx, mark):
    """The fake GPU box: yields (base URL, a function returning what reached it).

    Where the runner has a shell on the control-plane box (a local CP, the bench, the load lane via meta.cp_ssh) the
    box runs there and is registered at http://127.0.0.1: the lane's preview certificates come from Caddy's local CA,
    which its control plane does not trust, so a router that verifies TLS (as it must) could never reach a sandbox
    there. Everywhere else (Dev, prod) the box is a sandbox behind a public https preview URL."""
    if chaos._local_cp(ctx) or (ctx.t.meta.get("cp_ssh") or {}).get("host"):
        d = f"/tmp/giga-box-{mark}"
        b64 = base64.b64encode(BOX.encode()).decode()
        chaos.cp_run(ctx, f"mkdir -p {d} && echo {b64} | base64 -d > {d}/box.py", check=True)
        port = int(chaos.cp_run(ctx, "python3 -c 'import socket; s = socket.socket(); s.bind((\"127.0.0.1\", 0)); print(s.getsockname()[1])'",
                                check=True).strip())
        pid = chaos.cp_run(ctx, f"cd {d} && (setsid python3 box.py {shlex.quote(mark)} {port} {d}/box.jsonl </dev/null >/dev/null 2>&1 & echo $!)",
                           check=True).strip()
        try:
            g.until(lambda: chaos.cp_run(ctx, f"python3 -c 'import socket; socket.create_connection((\"127.0.0.1\", {port}), 1)' && echo up")
                    .strip().endswith("up"), 20, 0.5, "the fake box listening on the control-plane box")
            yield f"http://127.0.0.1:{port}/v1", lambda: _parse_log(chaos.cp_run(ctx, f"cat {d}/box.jsonl 2>/dev/null || true"))
        finally:
            chaos.cp_run(ctx, f"kill {pid} 2>/dev/null; rm -rf {d}")
        return
    sid = ctx.create(template=ctx.t.meta.get("net_template") or ctx.t.template)
    g.put_file(ctx, sid, "/root/giga_box.py", BOX.encode())
    ctx.exec(sid, f"setsid python3 /root/giga_box.py {shlex.quote(mark)} {PORT} </dev/null >/tmp/giga-box.out 2>&1 & sleep 0.3; echo ok", check_rc=False)
    g.until(lambda: ctx.exec(sid, f"python3 -c 'import socket; socket.create_connection((\"127.0.0.1\", {PORT}), 2)' && echo up",
                             check_rc=False)[0].strip().endswith("up"), 20, 0.5, "the fake box listening")
    code, ex, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/expose", {"port": PORT, "public": True})
    url = ex.get("url") if code == 200 and isinstance(ex, dict) else None
    if not url or "?" in url or not url.startswith("https://"):
        raise Fail(f"public expose of {PORT} -> {code}: {str(ex)[:200]} (wanted a tokenless https URL)")
    yield url.rstrip("/") + "/v1", lambda: _parse_log(ctx.exec(sid, "cat /tmp/giga-box.jsonl 2>/dev/null || true", check_rc=False)[0])


@check("inference.prototype_model_live", "inference", kind="correctness", cost="light")
def prototype_model_live(ctx):
    """A model on our own box goes live from one admin config write, no deploy: served from that box,
    private until granted, gone when removed. The box is a process on the control-plane box, or a sandbox behind a
    public preview URL where the runner has no shell there (_box)."""
    admin = _operator_key(ctx)
    if not admin:
        raise Skip("no operator credential for this target (meta.admin_key_file)")
    before = _protos(ctx, admin)  # Fails here on an API without the feature

    code, me, _ = ctx.req("GET", "/v1/me")
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/me -> {code}: no orgId")

    mark = re.sub(r"[^a-z0-9]", "", ctx.run_id.lower())[-10:] + format(int(time.time()) % 100000, "05d")
    pid = f"giga-proto-{mark}"
    with _box(ctx, mark) as (base, box_log):
        _lifecycle(ctx, admin, org, before, mark, pid, base, box_log)


def _lifecycle(ctx, admin, org, before, mark, pid, base, box_log):
    entry = {"id": pid, "name": f"Giga prototype {mark}", "url": base, "model": BOX_MODEL, "capacity": 2,
             "contextLength": 8192, "maxOutputTokens": 256, "price": {"input": 0, "cachedInput": 0, "output": 0}}
    want = f"giga-box:{mark}"

    registered = granted = False
    had_grants = None
    try:
        _put_protos(ctx, admin, [p for p in before if isinstance(p, dict) and p.get("id") != pid] + [entry])
        registered, t_put = True, time.monotonic()

        last = {}

        def served():
            c, b = _chat(ctx, pid, _as(admin))
            last.update(code=c, body=str(b)[:160])
            return c == 200 and _content(b) == want
        try:
            g.until(served, SERVED_S, 2.0, "the prototype served by its box")
        except Fail:
            raise Fail(f"{pid} not served by its box within {SERVED_S} s of the write: last {last}; "
                       f"the box saw {len(box_log())} requests")
        ctx.metric("prototype_first_served_s", round(time.monotonic() - t_put, 1))
        time.sleep(max(0.0, SETTLE_S - (time.monotonic() - t_put)))

        # Every node has it now: the admin is served each time, the org is refused as if it did not exist.
        for i in range(3):
            c, b = _chat(ctx, pid, _as(admin))
            if c != 200 or _content(b) != want:
                raise Fail(f"admin call {i + 1}/3 after {SETTLE_S} s -> {c}: {str(b)[:160]} (wanted the box's {want!r})")
            c, b = _chat(ctx, pid)
            if c != 404:
                raise Fail(f"ungranted org call {i + 1}/3 -> {c}: {str(b)[:160]} (a private model answers 404)")
        # The box's own dependency failing (424) is an outage, never the caller's error: 503, retryable (KRTX-6358).
        c, b, _ = ctx.req("POST", "/v1/inference/chat/completions", {"model": pid, "messages": [{"role": "user", "content": "giga-424"}]},
                          timeout=60, retry_503=False, headers=_as(admin))
        if c != 503:
            raise Fail(f"the box answered 424 and the caller got {c}: {str(b)[:160]} (wanted 503)")
        if _listed(ctx, pid):
            raise Fail(f"{pid} is listed in /v1/inference/models for an org that was never granted it")
        row = _listed(ctx, pid, _as(admin))
        if not row or row.get("private") is not True or row.get("context_length") != 8192:
            raise Fail(f"admin /v1/inference/models row for {pid}: {row} (wanted private, context_length 8192)")

        # A grant opens it: served by the box, or the org's own billing refusal (which comes after the grant check).
        overrides = _config_value(ctx, admin, "limits.org_overrides")
        if not isinstance(overrides, dict):
            raise Fail(f"limits.org_overrides is {str(overrides)[:80]}, wanted an object: refusing to grant without the org's current grants")
        prev = (overrides.get(org) or {}).get("inferenceModels") or []
        res = _grant(ctx, admin, org, {"set": {"inferenceModels": [*prev, pid]}})
        granted, t_grant = True, time.monotonic()
        # Restore exactly what this write replaced (the entry PATCH reports as old), not what was read before it.
        had_grants = (res.get("old") or {}).get("inferenceModels") if isinstance(res.get("old"), dict) else None
        time.sleep(SETTLE_S)
        c, b = _chat(ctx, pid)
        billing = isinstance(b, dict) and b.get("code") in ("payment_required", "insufficient_credits")
        if not ((c == 200 and _content(b) == want) or (c == 402 and billing)):
            raise Fail(f"granted org call {SETTLE_S} s after the grant -> {c}: {str(b)[:160]} "
                       f"(wanted the box's answer, or the org's billing 402)")
        ctx.note(f"granted org: {'served by the box' if c == 200 else 'billing 402 (org not paid)'}")
        if not _listed(ctx, pid):
            raise Fail(f"{pid} is not listed for the org {round(time.monotonic() - t_grant)} s after its grant")
    finally:
        if granted:
            if had_grants is None:
                _grant(ctx, admin, org, {"unset": ["inferenceModels"]})
            else:
                _grant(ctx, admin, org, {"set": {"inferenceModels": had_grants}})
        if registered:
            _put_protos(ctx, admin, [p for p in _protos(ctx, admin) if isinstance(p, dict) and p.get("id") != pid])

    # Removed: no node routes it to the box any more.
    seen = len(box_log())
    time.sleep(SETTLE_S)
    for i in range(3):
        c, b = _chat(ctx, pid, _as(admin))
        if c == 200 and _content(b) == want:
            raise Fail(f"call {i + 1}/3 {SETTLE_S} s after removal was still served by the box")
    log = box_log()
    if len(log) != seen:
        raise Fail(f"the box got {len(log) - seen} requests after {pid} was removed")
    wrong = [r for r in log if r.get("model") != BOX_MODEL]
    if wrong:
        raise Fail(f"the box was sent model {wrong[0].get('model')!r}, wanted the configured {BOX_MODEL!r}")
    ctx.metric("prototype_box_requests", len(log))


ERGO = "ergo-1.0"
RETIRED = "kimi-k3.1-pro"


@check("inference.kimi_k31_pro_served", "inference", kind="correctness", cost="light")
def kimi_k31_pro_served(ctx):
    """Kimi K3.1 Pro left the catalog on 2026-12-03 (Amazon Ergo replaced it). The id is kept, so a lane
    that runs an older main's check list still finds this name: it now proves Kimi is gone. /models lists
    neither kimi-k3.1-pro nor its abliterated twin, and a completion for it is not served under that id."""
    code, b, _ = ctx.req("GET", "/v1/inference/models", retry_503=False)
    if code in (403, 404):
        raise Skip(f"inference is not enabled for this key on this target ({code})")
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET /v1/inference/models -> {code}: {str(b)[:160]}")
    listed = {m.get("id") for m in b.get("data") or [] if isinstance(m, dict)}
    for gone in (RETIRED, f"{RETIRED}-abliterated"):
        if gone in listed:
            raise Fail(f"{gone} is still in /v1/inference/models")
    admin = _operator_key(ctx)
    code, b = _chat(ctx, RETIRED, headers=_as(admin) if admin else None)
    if code == 200 and isinstance(b, dict) and b.get("model") == RETIRED:
        raise Fail(f"{RETIRED} completion still answered 200 under its id")
    ctx.metric("kimi_k31_pro_refused_status", code)


@check("inference.ergo_served", "inference", kind="correctness", cost="light")
def ergo_served(ctx):
    """Amazon Ergo is listed (not first) with its limits and price, Kimi K3.1 Pro is gone, and a completion answers under Ergo's public id."""
    code, b, _ = ctx.req("GET", "/v1/inference/models", retry_503=False)
    if code in (403, 404):
        raise Skip(f"inference is not enabled for this key on this target ({code})")
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET /v1/inference/models -> {code}: {str(b)[:160]}")
    for gone in (RETIRED, f"{RETIRED}-abliterated"):
        if any(isinstance(m, dict) and m.get("id") == gone for m in b.get("data") or []):
            raise Fail(f"{gone} is still in /v1/inference/models")
    public = [m for m in b.get("data") or [] if isinstance(m, dict) and m.get("owned_by") == "platinum" and not m.get("private")
              and (m.get("pricing") or {}).get("input") is not None]
    entry = next((m for m in public if m.get("id") == ERGO), None)
    if not public:
        # A named model is listed only while one of its vendors has a key, and the load lane holds none
        # (verify/env-parity/allow.json). There the catalog still knows Ergo: its completion is refused as
        # model_unavailable by name, where an id the catalog lacks falls through to the GPU box route.
        admin = _operator_key(ctx)
        code, b = _chat(ctx, ERGO, headers=_as(admin) if admin else None)
        err = (b or {}).get("error") if isinstance(b, dict) else None
        if code != 503 or not isinstance(err, dict) or err.get("code") != "model_unavailable" or ERGO not in str(err.get("message")):
            raise Fail(f"no named model listed (no vendor key), and {ERGO} completion -> {code} {str(b)[:300]} "
                       f"(wanted 503 model_unavailable naming {ERGO})")
        ctx.metric("ergo_known_without_vendor_key", 1)
        return
    if entry is None:
        raise Fail(f"{ERGO} is not in /v1/inference/models")
    if public[0].get("id") == ERGO:
        raise Fail(f"{ERGO} is the first public chat model: Kortix up to v0.16.9 would take it as its default")
    want = {"context_length": 1_000_000, "reasoning_efforts": ["low", "medium", "high", "xhigh", "max"],
            "pricing": {"input": 1.5, "cached_input": 0.04, "output": 3.75}}
    got = {k: entry.get(k) for k in want}
    if got["pricing"]:
        got["pricing"] = {k: got["pricing"].get(k) for k in want["pricing"]}
    if got != want or ((entry.get("modalities") or {}).get("input") or []) != ["text"]:
        raise Fail(f"{ERGO} listed as {entry!r}, wanted {want} with text input only")

    code, b, _ = ctx.req("POST", "/v1/inference/chat/completions", {
        "model": ERGO, "max_tokens": 256, "reasoning_effort": "low",
        "messages": [{"role": "user", "content": "Reply with OK."}]}, timeout=120, retry_503=False)
    if code == 402:
        raise Skip(f"this target's org cannot pay for inference: {str(b)[:200]}")
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"{ERGO} completion -> {code} {str(b)[:300]}")
    cost = (b.get("usage") or {}).get("cost")
    if b.get("model") != ERGO or not isinstance(cost, (int, float)) or cost <= 0:
        raise Fail(f"{ERGO} completion answered model={b.get('model')!r} usage={b.get('usage')!r}")
    ctx.metric("ergo_cost_usd", cost)


@check("inference.ergo_fallback", "inference", kind="correctness", cost="light")
def ergo_fallback(ctx):
    """With the org granted Ergo's second vendor, a plain and a streamed completion answer under ergo-1.0; the grant is put back.
    A target with no vendor key refuses it by name instead."""
    admin = _operator_key(ctx)
    if not admin:
        raise Skip("no operator credential for this target (meta.admin_key_file)")
    code, me, _ = ctx.req("GET", "/v1/me")
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/me -> {code}: no orgId")
    field = "inferenceErgoFallback"
    old = (_config_value(ctx, admin, "limits.org_overrides") or {}).get(org, {}).get(field)
    try:
        _grant(ctx, admin, org, {"set": {field: True}})
        time.sleep(SETTLE_S)
        for stream in (False, True):
            c, b, _ = ctx.req("POST", "/v1/inference/chat/completions", {
                "model": ERGO, "max_tokens": 256, "reasoning_effort": "low", "stream": stream,
                "messages": [{"role": "user", "content": "Reply with OK."}]}, timeout=120, retry_503=False, raw=True)
            text = (b or b"").decode("utf-8", "replace") if isinstance(b, bytes) else str(b)
            if c == 402:
                raise Skip(f"this target's org cannot pay for inference: {text[:200]}")
            if c == 503 and "model_unavailable" in text:
                if _listed(ctx, ERGO):
                    raise Fail(f"{ERGO} is listed, and its completion -> 503 model_unavailable")
                ctx.metric("ergo_known_without_vendor_key", 1)
                return
            if c != 200 or f'"model":"{ERGO}"' not in text:
                raise Fail(f"{ERGO} with {field}, stream={stream} -> {c} {text[:300]}")
            if stream and "[DONE]" not in text:
                raise Fail(f"{ERGO} with {field}: the stream did not end with [DONE]: {text[-200:]}")
    finally:
        with ctx.cleanup_phase():
            _grant(ctx, admin, org, {"set": {field: old}} if isinstance(old, bool) else {"unset": [field]})


ABLITERATED = {
    "deepseek-v4.1-flash-abliterated": {"input": 0.36, "cached_input": 0.036, "output": 1.44},
}


@check("inference.abliterated_private", "inference", kind="correctness", cost="light")
def abliterated_private(ctx):
    """The abliterated models are private: an org without the grant neither sees them nor reaches them (404, as for
    a model that does not exist). The operator sees them marked private, claiming no zero retention, at their price,
    and a completion answers under the public id (or, on a target with no Morph key, is refused by name)."""
    code, b, _ = ctx.req("GET", "/v1/inference/models", retry_503=False)
    if code in (403, 404):
        raise Skip(f"inference is not enabled for this key on this target ({code})")
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET /v1/inference/models -> {code}: {str(b)[:160]}")
    seen = {m.get("id") for m in b.get("data") or [] if isinstance(m, dict)}
    leaked = sorted(seen & set(ABLITERATED))
    if leaked:
        raise Fail(f"an org without the grant is listed {leaked}")
    for mid in ABLITERATED:
        c, r = _chat(ctx, mid)
        err = (r or {}).get("error") if isinstance(r, dict) else None
        if c != 404 or not isinstance(err, dict) or err.get("code") != "model_not_found":
            raise Fail(f"an org without the grant: {mid} completion -> {c} {str(r)[:200]} (wanted 404 model_not_found)")
    ctx.metric("abliterated_refused_without_grant", len(ABLITERATED))

    admin = _operator_key(ctx)
    if not admin:
        return
    code, b, _ = ctx.req("GET", "/v1/inference/models", retry_503=False, headers=_as(admin))
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"operator GET /v1/inference/models -> {code}: {str(b)[:160]}")
    rows = {m.get("id"): m for m in b.get("data") or [] if isinstance(m, dict) and m.get("id") in ABLITERATED}
    for mid, pricing in ABLITERATED.items():
        row = rows.get(mid)
        c, r, _ = ctx.req("POST", "/v1/inference/chat/completions", {
            "model": mid, "max_tokens": 64, "reasoning_effort": "low",
            "messages": [{"role": "user", "content": "Reply with OK."}]}, timeout=120, retry_503=False, headers=_as(admin))
        if row is None:
            # Listed only while Morph has a key; the load lane holds none (verify/env-parity/allow.json).
            err = (r or {}).get("error") if isinstance(r, dict) else None
            if c != 503 or not isinstance(err, dict) or err.get("code") != "model_unavailable" or mid not in str(err.get("message")):
                raise Fail(f"{mid} unlisted for the operator, and its completion -> {c} {str(r)[:200]} (wanted 503 model_unavailable)")
            continue
        got = {"private": row.get("private"), "zdr": row.get("zdr"), "data_collection": row.get("data_collection"),
               "pricing": {k: (row.get("pricing") or {}).get(k) for k in pricing}}
        want = {"private": True, "zdr": False, "data_collection": None, "pricing": pricing}
        if got != want:
            raise Fail(f"{mid} listed as {got}, wanted {want}")
        cost = (r.get("usage") or {}).get("cost") if isinstance(r, dict) else None
        if c != 200 or r.get("model") != mid or not isinstance(cost, (int, float)) or cost <= 0:
            raise Fail(f"{mid} completion -> {c} {str(r)[:300]}")
        ctx.metric(f"{mid.replace('-', '_').replace('.', '')}_cost_usd", cost)


DSV_FLASH = "deepseek-v4.1-flash"
WEATHER_TOOL = [{"type": "function", "function": {
    "name": "get_weather", "description": "Current weather for a city",
    "parameters": {"type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"]}}}]


@check("inference.deepseek_flash_served", "inference", kind="correctness", cost="light")
def deepseek_flash_served(ctx):
    """DeepSeek V4.1 Flash, the first-listed model (Morph serves the 1214 checkpoint first since 2026-12-15),
    answers a plain line, calls a tool with the right argument, and answers with reasoning off, all under
    its public id. Which checkpoint served is not visible to a caller: alert-cron's vendor probe sends the
    routed Morph id every 2 minutes and pages on a 404."""
    code, b, _ = ctx.req("GET", "/v1/inference/models", retry_503=False)
    if code in (403, 404):
        raise Skip(f"inference is not enabled for this key on this target ({code})")
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET /v1/inference/models -> {code}: {str(b)[:160]}")
    public = [m for m in b.get("data") or [] if isinstance(m, dict) and m.get("owned_by") == "platinum" and not m.get("private")
              and (m.get("pricing") or {}).get("input") is not None]
    if not public:
        # No vendor key on this target (the load lane holds none): the catalog still knows the model and
        # refuses it by name, as ergo_served checks.
        admin = _operator_key(ctx)
        c, r = _chat(ctx, DSV_FLASH, headers=_as(admin) if admin else None)
        err = (r or {}).get("error") if isinstance(r, dict) else None
        if c != 503 or not isinstance(err, dict) or err.get("code") != "model_unavailable" or DSV_FLASH not in str(err.get("message")):
            raise Fail(f"no named model listed, and {DSV_FLASH} completion -> {c} {str(r)[:300]} (wanted 503 model_unavailable)")
        ctx.metric("dsv_flash_known_without_vendor_key", 1)
        return
    if not any(m.get("id") == DSV_FLASH for m in public):
        raise Fail(f"{DSV_FLASH} is not in /v1/inference/models while {sorted(m.get('id') for m in public)} are")

    def ask(body, label):
        t0 = time.time()
        c, r, _ = ctx.req("POST", "/v1/inference/chat/completions", dict(body, model=DSV_FLASH), timeout=120, retry_503=False)
        if c == 402:
            raise Skip(f"this target's org cannot pay for inference: {str(r)[:200]}")
        if c != 200 or not isinstance(r, dict) or r.get("model") != DSV_FLASH:
            raise Fail(f"{DSV_FLASH} {label} -> {c} {str(r)[:300]}")
        ctx.time(f"dsv_flash_{label}", (time.time() - t0) * 1000)
        choice = r["choices"][0]
        return dict(choice["message"], finish_reason=choice.get("finish_reason"))

    # Effort low and room to spare: a vendor that reasons by default must not spend the budget before the answer.
    m = ask({"max_tokens": 1024, "reasoning_effort": "low",
             "messages": [{"role": "user", "content": "Reply with exactly the word: pong"}]}, "plain")
    if "pong" not in (m.get("content") or "").lower():
        raise Fail(f"{DSV_FLASH} plain answered {str(m.get('content'))[:120]!r} (finish_reason {m.get('finish_reason')})")
    m = ask({"max_tokens": 1024, "reasoning_effort": "low", "tools": WEATHER_TOOL,
             "messages": [{"role": "user", "content": "What's the weather in Paris right now? Use the tool."}]}, "tool")
    calls = [c.get("function") or {} for c in m.get("tool_calls") or []]
    if not any(f.get("name") == "get_weather" and "paris" in str(f.get("arguments")).lower() for f in calls):
        raise Fail(f"{DSV_FLASH} did not call get_weather for Paris (finish_reason {m.get('finish_reason')}): {str(m)[:300]}")
    m = ask({"max_tokens": 50, "reasoning_effort": "none",
             "messages": [{"role": "user", "content": "What is 17*23? Answer with the number only."}]}, "no_reasoning")
    if "391" not in (m.get("content") or ""):
        raise Fail(f"{DSV_FLASH} with reasoning off answered {str(m.get('content'))[:120]!r} (finish_reason {m.get('finish_reason')})")


VOICE_FAST = ("qwen3.8-27b", "gpt-oss-20b")


@check("inference.voice_fast_served", "inference", kind="correctness", cost="light")
def voice_fast_served(ctx):
    """The Kortix voice's fast models (DeepSeek V4.1 Flash, Morph 1214 first since 2026-12-16, Zen second behind a
    2.5 s failover) are private: an org without the grant gets 404 model_not_found. The operator gets a voice-sized
    answer (JSON, 40 tokens, reasoning off, the voice's Groq/OpenRouter fields included) under each public id, or on a
    target with no vendor key a 503 model_unavailable naming it. Per-request latency is recorded."""
    code, b, _ = ctx.req("GET", "/v1/inference/models", retry_503=False)
    if code in (403, 404):
        raise Skip(f"inference is not enabled for this key on this target ({code})")
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET /v1/inference/models -> {code}: {str(b)[:160]}")
    granted = {m.get("id") for m in b.get("data") or [] if isinstance(m, dict)} & set(VOICE_FAST)
    admin = _operator_key(ctx)
    if not granted:
        for mid in VOICE_FAST:
            c, r = _chat(ctx, mid)
            err = (r or {}).get("error") if isinstance(r, dict) else None
            if c != 404 or not isinstance(err, dict) or err.get("code") != "model_not_found":
                raise Fail(f"an org without the grant: {mid} completion -> {c} {str(r)[:200]} (wanted 404 model_not_found)")
    if not admin and not granted:
        return
    headers = _as(admin) if admin and not granted else None
    for mid in VOICE_FAST:
        t0 = time.time()
        c, r, _ = ctx.req("POST", "/v1/inference/chat/completions", {
            "model": mid, "max_tokens": 40, "reasoning_effort": "none", "reasoning_format": "hidden",
            "provider": {"only": ["x"]}, "response_format": {"type": "json_object"},
            "messages": [{"role": "system", "content": 'Reply with JSON only: {"intent": "<one word>"}'},
                         {"role": "user", "content": "play some jazz"}]}, timeout=60, retry_503=False, headers=headers)
        ms = (time.time() - t0) * 1000
        if c == 503:
            err = (r or {}).get("error") if isinstance(r, dict) else None
            if not isinstance(err, dict) or err.get("code") != "model_unavailable" or mid not in str(err.get("message")):
                raise Fail(f"{mid} completion -> 503 {str(r)[:200]} (wanted model_unavailable naming it)")
            ctx.metric(f"{mid.replace('-', '_').replace('.', '')}_known_without_vendor_key", 1)
            continue
        if c == 402:
            raise Skip(f"this target's org cannot pay for inference: {str(r)[:200]}")
        content = _content(r) if c == 200 else None
        if c != 200 or not isinstance(r, dict) or r.get("model") != mid or not (content or "").strip().startswith("{"):
            raise Fail(f"{mid} voice-sized completion -> {c} {str(r)[:300]}")
        ctx.time(f"voice_{mid.replace('-', '_').replace('.', '')}", ms)
