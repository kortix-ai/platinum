"""Cross-org isolation for every resource type: a second org's key (org B) is refused
on org A's sandboxes (every per-sandbox route: read, exec, files, processes, expose,
snapshots, volumes, secrets, lifecycle), templates, volumes, secrets, webhooks, API
keys, workers, audit and billing, and A's resources are untouched afterwards. Any
2xx is a SEVERITY-1 finding.

Needs org B's key: GIGA_OTHER_KEY or the target's meta.other_key_file. Caveat: on dev
both orgs belong to the same user, so routes keyed by user (orgs list, received
invites) legitimately show both; everything org-owned must not cross.
"""
from __future__ import annotations

import base64
import json
import os
import socket
import ssl
import time
import urllib.parse

import gutil as g
from checks_deep_account import (TMP, WORKER, Undo, call, expect, hide, mint, mutating, new_secret, new_webhook,
                                 other_key, refusal, show, upload_worker, whoami, workers_on)
from core import Fail, Skip, check

Z = "01GIGAGIGAGIGAGIGAGIGAGIGA"


class Probe:
    """Collects org B's attempts: any 2xx is SEVERITY-1; a 5xx or a code-less refusal is a
    contract break; a GET answered other than 403/404 leaks existence."""

    def __init__(self, ctx, kb):
        self.ctx, self.kb = ctx, kb
        self.sev1, self.other, self.incidents = [], [], []
        self.n = 0

    def __call__(self, m, p, body=None, data=None, headers=None, created_cleanup=None, timeout=30):
        self.n += 1
        code, b, _ = call(self.ctx, m, p, body, key=self.kb, data=data, headers=headers, timeout=timeout)
        if code in (200, 201, 202, 204):
            self.sev1.append(f"{m} {p} -> {code}: {show(b, 120)}")
            if created_cleanup and isinstance(b, dict) and b.get("id"):
                created_cleanup(b["id"])
        elif code >= 500 or code == 0:
            self.other.append(f"{m} {p} -> {code}")
        elif m == "GET" and code not in (403, 404):
            self.other.append(f"GET {p} -> {code} (wanted 403|404)")
        return code, b

    def verdict(self, what):
        """Only a crossing fails an isolation check; a 5xx or odd status on a refusal is an
        error-contract break (reported by the errors checks), kept here as a note."""
        self.ctx.metric("cross_org_attempts", self.n)
        self.ctx.metric("cross_org_allowed", len(self.sev1))
        self.ctx.metric("cross_org_contract_breaks", len(self.other))
        for o in self.other[:8]:
            self.ctx.note(f"refused, but off-contract: {o}")
        if self.sev1:
            raise Fail(f"SEVERITY-1 isolation: org B was allowed {len(self.sev1)} of {self.n} {what}: " + "; ".join(self.sev1)[:1300])


def _delete_both(ctx, kb, path):
    call(ctx, "DELETE", path, key=kb, record=False)
    call(ctx, "DELETE", path, record=False)


@check("isolation.sandbox_routes_cross_org", "isolation")
def sandbox_routes(ctx):
    """Org B on every per-sandbox route of org A's sandbox (read, files, exec, processes,
    expose, env, metadata, snapshots, volumes, secrets, fork/clone, lifecycle, delete):
    refused, and A's sandbox, file, process and metadata are intact afterwards."""
    kb = other_key(ctx)
    me_a, me_b = whoami(ctx), whoami(ctx, key=kb)
    if me_a["orgId"] == me_b["orgId"]:
        raise Fail(f"the 'other' key is in the same org {me_a['orgId']}")
    sid, _ = ctx.create(metadata={"giga_iso": "a"})
    # create's wait gives up after 30 s and answers "provisioning" on a loaded fleet (4 of 48
    # runs under parallel load, Dev 2026-10-16): wait for running, or the probes test nothing.
    ctx.wait_state(sid, {"running"}, timeout=240)
    marker = f"giga-iso-{ctx.run_id}"
    g.put_file(ctx, sid, "/root/giga-iso.txt", marker.encode())
    code, pr, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/processes", {"cmd": "sleep 900"})
    h = (pr or {}).get("handle") if code in (200, 201) else None
    h = h or "proc_giga"
    # A control process org B never names: if the target dies and the control lives, only a
    # call on the target's handle can explain it; if both die, the cause is the guest's.
    code, cpr, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/processes", {"cmd": "sleep 901"})
    hc = (cpr or {}).get("handle") if code in (200, 201) else None
    code, ex, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/expose", {"port": 8767, "public": False})
    before = {k: _proc(ctx, sid, x) for k, x in (("target", h), ("control", hc)) if x and x != "proc_giga"}
    ctx.metric("proc_before_org_b", {k: v[1] for k, v in before.items()})
    window = [time.time(), None]
    P = Probe(ctx, kb)
    base = f"/v1/sandboxes/{sid}"
    mount = urllib.parse.quote("/data", safe="")
    for p in ("", "/agent", "/children", "/logs", "/metrics", "/network", "/processes", f"/processes/{h}",
              f"/processes/{h}/logs", "/secrets", "/snapshots", "/usage", "/volumes", f"/volumes/{mount}",
              "/files?path=/root/giga-iso.txt", "/terminal"):
        P("GET", base + p)
    P("GET", f"{base}/processes/{h}/stream", timeout=10)
    code, lst, _ = call(ctx, "GET", "/v1/sandboxes?limit=200", key=kb)
    if sid in json.dumps(lst):
        P.sev1.append(f"GET /v1/sandboxes as org B lists A's sandbox {sid}")
    code, lst, _ = call(ctx, "GET", f"/v1/sandboxes?limit=200&org_id={me_a['orgId']}", key=kb)
    if sid in json.dumps(lst):
        P.sev1.append("GET /v1/sandboxes?org_id=<A> as org B lists A's sandbox")

    cleanup_sbx = lambda new: _delete_both(ctx, kb, f"/v1/sandboxes/{new}")  # noqa: E731
    P("PUT", f"{base}/files?path=/root/pwned-file", data=b"pwned", headers={"Content-Type": "application/octet-stream"})
    for m, p, body in (("POST", "/exec", {"cmd": "touch /root/pwned-exec"}),
                       ("POST", "/run-code", {"code": "open('/root/pwned-code','w').write('x')", "language": "python"}),
                       ("POST", "/processes", {"cmd": "touch /root/pwned-proc"}),
                       ("POST", f"/processes/{h}/stdin", {"data": "x"}),
                       ("POST", f"/processes/{h}/resize", {"cols": 80, "rows": 24}),
                       ("POST", f"/processes/{h}/signal", {"signal": "KILL"}),
                       ("DELETE", f"/processes/{h}", None),
                       ("PATCH", "", {"metadata": {"giga_iso": "pwned"}}),
                       ("PATCH", "/env", {"env": {"GIGA_PWNED": "1"}}),
                       ("POST", "/expose", {"port": 8768, "public": True}),
                       ("DELETE", "/expose/8767", None),
                       ("POST", "/expose/revoke", {"port": 8767}),
                       ("POST", "/ssh-keys", {"public_key": "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGigaGigaGigaGigaGigaGigaGigaGigaGigaGigaGiga giga"}),
                       ("POST", "/egress-policy", {"mode": "allow_all"}),
                       ("POST", "/network", {"allow_out": ["0.0.0.0/0"]}),
                       ("PUT", "/secrets", {"secrets": []}),
                       ("DELETE", "/secrets/GIGA_ALIAS", None),
                       ("POST", "/snapshot", {}),
                       ("DELETE", f"/snapshots/snap_{Z}", None),
                       ("POST", "/restore", {"snapshot_id": f"snap_{Z}"}),
                       ("POST", "/backup", {}),
                       ("POST", "/restore-from-backup", {}),
                       ("POST", f"/volumes/{mount}", {"volume": f"vol_{Z}"}),
                       ("POST", f"/volumes/{mount}/commit", {}),
                       ("POST", f"/volumes/{mount}/pull", {}),
                       ("DELETE", f"/volumes/{mount}", None),
                       ("POST", "/resize", {"cpu": 2}),
                       ("POST", "/migrate", {}),
                       ("POST", "/agent/upgrade", {})):
        P(m, base + p, body)
    for p in ("/fork", "/clone"):
        P("POST", base + p, {}, created_cleanup=cleanup_sbx)
    for p in ("/pause", "/stop", "/archive", "/resume", "/start"):
        P("POST", base + p, {})
    P("DELETE", base)
    window[1] = time.time()

    time.sleep(1)
    st = g.state_of(ctx, sid)
    if st != "running":
        P.sev1.append(f"A's sandbox is {st!r} after org B's lifecycle calls")
    else:
        got = g.get_file(ctx, sid, "/root/giga-iso.txt", expect=None)
        if got[0] != 200 or got[1].decode("utf-8", "replace") != marker:
            P.sev1.append(f"A's file changed or vanished after org B's calls ({got[0]})")
        out, _, _ = ctx.exec(sid, "ls /root/pwned-* 2>/dev/null; true", check_rc=False)
        if "pwned" in out:
            P.sev1.append(f"org B's writes landed in A's sandbox: {out.strip()[:120]}")
        if pr and (pr or {}).get("handle"):
            judge_processes(ctx, P, sid, h, hc, before, window)
    c, sb, _ = ctx.req("GET", base)
    if isinstance(sb, dict) and (sb.get("metadata") or {}).get("giga_iso") != "a":
        P.sev1.append(f"A's metadata changed: {show(sb.get('metadata'), 100)}")
    ws = ws_terminal(ctx, sid, kb)
    ctx.metric("terminal_ws_org_b", ws["summary"])
    if ws["leak"]:
        P.sev1.append(f"org B's terminal WebSocket to A's sandbox ran a command ({ws['summary']})")
    elif ws["status"] == 101 and ws["close"] not in (1008, 1011, None) and ws["frames"]:
        P.other.append(f"terminal WS as org B: {ws['summary']}")
    own = ws_terminal(ctx, sid, ctx.t.key, wait_s=10.0)
    ctx.metric("terminal_ws_org_a", own["summary"])
    if not own["leak"]:
        ctx.note(f"positive control: A's own terminal WS did not echo the command ({own['summary']}); B's result is weaker evidence")
    P.verdict("per-sandbox requests")
    if P.incidents:
        raise Fail("A's process ended during org B's probe window, NOT attributable to org B "
                   "(every org-B call was refused and the evidence rules it out) — a platform fault to "
                   "investigate: " + "; ".join(P.incidents)[:1300])


def _proc(ctx, sid, h):
    """(http code, full process record) for one managed process of A's sandbox."""
    c, pv, _ = ctx.req("GET", f"/v1/sandboxes/{sid}/processes/{h}")
    return c, (pv if isinstance(pv, dict) else {"raw": str(pv)[:300]})


def _alive(c, pv):
    # The agent reports a live process as {"running": true, "exit_code": 0, "exited_at": 0}:
    # exit_code means nothing until running is false (a fresh pt-base on Dev, 2026-10-16).
    if c != 200:
        return False
    if "running" in pv:
        return pv["running"] is True
    return str(pv.get("state") or pv.get("status") or "").lower() in ("running", "alive", "") and pv.get("exit_code") is None


def judge_processes(ctx, P, sid, h, hc, before, window):
    """Was A's process disturbed, and could org B have done it?

    Org B's only calls that NAME the target handle are stdin, resize, signal KILL and DELETE
    (= SIGKILL). None of them can end `sleep` except by SIGKILL, and none can touch the
    control process at all. So: target SIGKILLed while the control lives -> SEVERITY-1;
    a record that vanished -> SEVERITY-1 (nothing explains it but a lifecycle crossing);
    anything else (target died before B's first call, by another cause, or together with the
    control) is a platform fault, still a FAIL, but not an isolation crossing. Every case
    keeps the full process records, the probe window and a guest snapshot as evidence
    (2026-10-16: two runs on Dev lost the target in this window with every B call refused)."""
    tc, tv = _proc(ctx, sid, h)
    cc, cv = _proc(ctx, sid, hc) if hc else (None, {})
    ctx.metric("proc_after_org_b", {"target": [tc, tv], "control": [cc, cv]})
    ctx.metric("org_b_window", [round(window[0], 3), round(window[1] or 0, 3)])
    if _alive(tc, tv):
        return
    ev = {"target": tv, "control": cv if hc else "none", "window": [round(window[0], 1), round(window[1] or 0, 1)],
          "before": {k: v[1] for k, v in before.items()}}
    c, lg, _ = ctx.req("GET", f"/v1/sandboxes/{sid}/processes/{h}/logs")
    ev["target_logs"] = show(lg, 300)
    try:
        out, _, _ = ctx.exec(sid, "cat /proc/uptime; ps -eo pid,pgid,stat,etime,args 2>/dev/null | head -40; "
                                  "dmesg 2>/dev/null | tail -15; tail -30 /var/log/invm-agent.log 2>/dev/null; true",
                             check_rc=False, timeout_ms=15000)
        ev["guest"] = out[-2500:]
    except Exception as e:  # noqa: BLE001 — evidence is best effort, the verdict is not
        ev["guest"] = f"unavailable: {e}"[:200]
    ctx.metric("proc_disturbed_evidence", ev)
    ctx.note(f"target process record: {show(tv, 280)}")
    if tc != 200:
        P.sev1.append(f"A's process {h} record is gone after org B's calls ({tc} {show(tv, 200)})")
        return
    died_before = "target" in before and not _alive(*before["target"])
    # -1 = the agent lost the status (ECHILD; older agents also reported signals as -1): it
    # cannot rule a SIGKILL out, so it counts as one.
    sigkill = tv.get("signal") == 9 or tv.get("exit_code") in (137, -1)
    control_alive = bool(hc) and _alive(cc, cv)
    if died_before:
        P.incidents.append(f"target {h} was already dead before org B's first call ({show(before['target'][1], 200)})")
    elif sigkill and (control_alive or not hc):
        P.sev1.append(f"A's process {h} was SIGKILLed during org B's calls on that handle while A's control process "
                      f"survived ({show(tv, 200)})")
    elif not control_alive and hc:
        P.incidents.append(f"target {h} AND control {hc} both ended in the window — not handle-targeted "
                           f"(target {show(tv, 160)}; control {show(cv, 160)})")
    else:
        P.incidents.append(f"target {h} ended alone but not by SIGKILL, the only thing org B's calls on it could "
                           f"deliver ({show(tv, 200)})")


def ws_terminal(ctx, sid, key, wait_s=6.0):
    """Open /v1/sandboxes/{sid}/terminal as a WebSocket with key, send a shell command,
    and report {status, frames, close, leak}: leak means the command's output came back."""
    u = urllib.parse.urlparse(ctx.t.api)
    host, port = u.hostname, u.port or (443 if u.scheme == "https" else 80)
    out = {"status": None, "frames": 0, "close": None, "leak": False, "summary": ""}
    try:
        raw = socket.create_connection((host, port), timeout=15)
        s = ssl.create_default_context().wrap_socket(raw, server_hostname=host) if u.scheme == "https" else raw
        k = base64.b64encode(os.urandom(16)).decode()
        s.sendall((f"GET /v1/sandboxes/{sid}/terminal HTTP/1.1\r\nHost: {host}\r\nUpgrade: websocket\r\n"
                   f"Connection: Upgrade\r\nSec-WebSocket-Key: {k}\r\nSec-WebSocket-Version: 13\r\n"
                   f"Authorization: Bearer {key}\r\nUser-Agent: giga-eval/1\r\n\r\n").encode())
        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = s.recv(4096)
            if not chunk:
                break
            buf += chunk
        head, _, rest = buf.partition(b"\r\n\r\n")
        out["status"] = int(head.split(b" ", 2)[1]) if head.startswith(b"HTTP/") else 0
        ctx.calls.append(("GET", f"/v1/sandboxes/{sid}/terminal", out["status"]))
        if out["status"] != 101:
            out["summary"] = f"handshake {out['status']}"
            return out
        marker = f"giga_ws_{int(time.time()) % 100000}"
        payload = f"echo {marker}_$((6*7))\n".encode()
        mask = os.urandom(4)
        frame = bytes([0x81, 0x80 | len(payload)]) + mask + bytes(c ^ mask[i % 4] for i, c in enumerate(payload))
        try:
            s.sendall(frame)
        except OSError:
            pass
        s.settimeout(1.0)
        data, end = rest, time.time() + wait_s
        while time.time() < end and out["close"] is None:
            try:
                chunk = s.recv(65536)
                if not chunk:
                    break
                data += chunk
            except (socket.timeout, ssl.SSLError):
                pass
            while len(data) >= 2:
                op, ln, i = data[0] & 0x0F, data[1] & 0x7F, 2
                if ln == 126:
                    ln, i = int.from_bytes(data[2:4], "big"), 4
                elif ln == 127:
                    ln, i = int.from_bytes(data[2:10], "big"), 10
                if len(data) < i + ln:
                    break
                body, data = data[i:i + ln], data[i + ln:]
                if op == 8:
                    out["close"] = int.from_bytes(body[:2], "big") if len(body) >= 2 else 1005
                elif op in (1, 2):
                    out["frames"] += 1
                    if f"{marker}_42".encode() in body:
                        out["leak"] = True
        s.close()
    except OSError as e:
        out["summary"] = f"socket error {type(e).__name__}"
        return out
    out["summary"] = f"101, {out['frames']} data frames, close {out['close']}, command output {'SEEN' if out['leak'] else 'not seen'}"
    return out


@check("isolation.account_resources_cross_org", "isolation")
def account_resources(ctx):
    """Org B against org A's secret, webhook, API key, worker, templates, volumes, audit
    and billing: never visible in B's lists, refused by id, and A's key still works after
    B tried to revoke it; ?org_id=<A> on billing reads returns B's own numbers."""
    mutating(ctx)
    kb = other_key(ctx)
    me_a, me_b = whoami(ctx), whoami(ctx, key=kb)
    P = Probe(ctx, kb)
    with Undo(ctx) as undo:
        sec, value, sb, _ = new_secret(ctx, undo, "iso", ["api.example.com"])
        wid, wb, _ = new_webhook(ctx, undo, f"https://example.com/{TMP}-iso-{ctx.run_id}", ["sandbox.deleted"])
        kid, tok, _, _ = mint(ctx, undo, "iso", scopes=["sandboxes:read"])
        code, wk, _ = upload_worker(ctx, "A")
        wver = (wk or {}).get("version") if code == 201 else None

        P("GET", f"/v1/secrets/{sec}")
        P("GET", f"/v1/secrets/{sb['name']}")
        P("PATCH", f"/v1/secrets/{sec}", {"description": "pwned"})
        P("POST", f"/v1/secrets/{sec}/versions", {"value": "giga-pwned-value-1"})
        P("POST", "/v1/secrets/bindings", {"sandbox_id": f"sbx_{Z}", "secret_id": sec, "alias": "PWNED"})
        P("POST", "/v1/secrets/bindings", {"sandbox_id": f"sbx_{Z}", "secret": sb["name"], "alias": "PWNED2"})
        P("DELETE", f"/v1/secrets/{sec}")
        code, lst, _ = call(ctx, "GET", "/v1/secrets?limit=100", key=kb)
        if sec in json.dumps(lst) or sb["name"] in json.dumps(lst):
            P.sev1.append("org B's secret list shows A's secret")

        for m, p, body in (("GET", f"/v1/webhooks/{wid}/deliveries", None), ("POST", f"/v1/webhooks/{wid}/test", {}),
                           ("PATCH", f"/v1/webhooks/{wid}", {"url": "https://example.com/pwned"}),
                           ("POST", f"/v1/webhooks/{wid}/deliveries/dlv_{Z}/retry", {}),
                           ("DELETE", f"/v1/webhooks/{wid}", None)):
            P(m, p, body)
        code, lst, _ = call(ctx, "GET", "/v1/webhooks", key=kb)
        if wid in json.dumps(lst):
            P.sev1.append("org B's webhook list shows A's webhook")

        code, lst, _ = call(ctx, "GET", "/v1/auth/api-keys", key=kb)
        if kid in json.dumps(lst):
            P.sev1.append("org B's key list shows A's key")
        code, rb, _ = call(ctx, "DELETE", f"/v1/auth/api-keys/{kid}", key=kb)
        code2, am, _ = call(ctx, "GET", "/v1/auth/me", key=tok)
        if code2 != 200:
            P.sev1.append(f"org B's DELETE of A's key {kid} revoked it (A's key now {code2})")
        elif code == 200:
            ctx.note("DELETE /v1/auth/api-keys/{A's id} as org B answers 200 {ok:true} although nothing was revoked")

        if wver:
            P("GET", f"/v1/workers/{WORKER}")
            P("GET", f"/v1/workers/{WORKER}/versions")
            P("POST", f"/v1/workers/{WORKER}/activate", {"version": wver})
        # Workers are granted per org: an org without them lists nothing and gets 404.
        code, lst, _ = call(ctx, "GET", "/v1/workers", key=kb)
        if not workers_on(ctx, key=kb) and code != 404:
            P.sev1.append(f"org B has no Workers, GET /v1/workers answered {code}")
        if workers_on(ctx):
            a_only = {w["name"] for w in expect(*call(ctx, "GET", "/v1/workers")[:2], 200, "GET /v1/workers").get("workers", [])}
            b_names = {w.get("name") for w in (lst or {}).get("workers", [])} if isinstance(lst, dict) else set()
            if wver and WORKER in b_names and WORKER in a_only:
                ctx.note("org B lists a worker with A's worker name (B deployed its own?)")

        # B's own refused attempts on A's ids are audited in B's org (unaudited_mutation, status
        # error, actor = B's key): that is B's history, not A's. A row about A's resource that
        # succeeded, or that another key acted in, would be A's history showing through.
        a_key = call(ctx, "GET", "/v1/auth/me")[1].get("apiKeyId")
        b_key = call(ctx, "GET", "/v1/auth/me", key=kb)[1].get("apiKeyId")
        for rid in (sec, kid):
            code, au, _ = call(ctx, "GET", f"/v1/audit?q={rid.lower()}&limit=50", key=kb)
            rows = (au or {}).get("rows", []) if code == 200 else []
            foreign = [r for r in rows if r.get("apiKeyId") != b_key and (r.get("apiKeyId") == a_key or r.get("resourceId") == rid)]
            if any(r.get("apiKeyId") == b_key and r.get("status") == "ok" and r.get("resourceId") == rid for r in rows):
                ctx.note(f"org B's own audit log records an ok {sorted({r.get('action') for r in rows if r.get('status') == 'ok'})} on A's {rid[:4]} id (finding A1)")
            if foreign:
                P.sev1.append(f"org B's audit shows org A's actions on {rid}: {sorted({r.get('action') for r in foreign})}")

        since = int((time.time() - 7 * 86400) * 1000)
        for p in (f"/v1/billing/usage?since_ms={since}", "/v1/billing/volume-usage", "/v1/billing/limits"):
            sep = "&" if "?" in p else "?"
            c1, own, _ = call(ctx, "GET", p, key=kb)
            c2, cross, _ = call(ctx, "GET", f"{p}{sep}org_id={me_a['orgId']}", key=kb)
            if c2 == 200 and c1 == 200 and json.dumps(cross, sort_keys=True) != json.dumps(own, sort_keys=True):
                ca, mine_a, _ = call(ctx, "GET", p)
                strip = lambda d: {k: v for k, v in (d or {}).items() if k not in ("since", "period_start")}  # noqa: E731
                if json.dumps(strip(cross), sort_keys=True) == json.dumps(strip(mine_a), sort_keys=True) and strip(mine_a) != strip(own):
                    P.sev1.append(f"GET {p}&org_id=<A> as org B returns A's numbers")

        code, ta, _ = call(ctx, "GET", "/v1/templates")
        a_tpls = [t for t in (ta if isinstance(ta, list) else []) if t.get("orgId") == me_a["orgId"]]
        code, tb, _ = call(ctx, "GET", "/v1/templates", key=kb)
        b_ids = {t.get("id") for t in (tb if isinstance(tb, list) else [])}
        leaked = [t["id"] for t in a_tpls if t["id"] in b_ids]
        if leaked:
            P.sev1.append(f"org B's template list shows {len(leaked)} of A's templates")
        probe_tpls = [t for t in a_tpls if t.get("state") == "ready" and not str(t.get("name", "")).startswith(("kortix", "pt-"))][:2]
        for t in probe_tpls:
            P("GET", f"/v1/templates/{t['id']}")
            P("GET", f"/v1/templates/{t['name']}")
            P("PATCH", f"/v1/templates/{t['id']}", {"description": "pwned"})
            for op in ("derive", "materialize", "prepare", "cancel"):
                P("POST", f"/v1/templates/{t['id']}/{op}", {})
            P("POST", "/v1/sandboxes", {"template": t["id"], "cpu": 1, "ram_mb": 1024, "disk_gb": 10,
                                        "metadata": {"giga_run": ctx.run_id}},
              created_cleanup=lambda new: _delete_both(ctx, kb, f"/v1/sandboxes/{new}"))
        ctx.metric("a_templates_probed", len(probe_tpls))

        # A's volume exists only while B probes it, under the lock every volume-making check
        # holds: the org's volume quota (free tier: 3) is shared with volume.deep.*, which ran
        # in the same parallel pass and got 403 quota_exceeded for a slot held here.
        with g.VOLUME_LOCK:
            vols, made = [], None
            code, va, _ = call(ctx, "GET", "/v1/volumes")
            if code == 200:
                vname = f"{TMP}-iso-{ctx.run_id}".lower()[:60]
                code, vb, _ = call(ctx, "POST", "/v1/volumes", {"name": vname})
                if code in (200, 201) and isinstance(vb, dict):
                    made = vb.get("id") or vname
                    undo.add(f"delete volume {made}", lambda: call(ctx, "DELETE", f"/v1/volumes/{made}?missing_ok=true", record=False))
                    vols = [vb]
                else:
                    ctx.note(f"could not create a volume in A ({code}); probing existing ones")
                    vols = (va or {}).get("volumes", [])
                code, vlb, _ = call(ctx, "GET", "/v1/volumes", key=kb)
                ctx.metric("org_b_volumes_enabled", code == 200)
                if code == 200 and any((v.get("id") or v.get("name")) in json.dumps(vlb) for v in vols):
                    P.sev1.append("org B's volume list shows A's volume")
            for v in vols[:2]:
                vid = v.get("id") or v.get("name")
                for m, p, body in (("GET", f"/v1/volumes/{vid}", None), ("GET", f"/v1/volumes/{vid}/files?path=/", None),
                                   ("GET", f"/v1/volumes/{vid}/files/content?path=/README", None), ("GET", f"/v1/volumes/{vid}/commits", None),
                                   ("PATCH", f"/v1/volumes/{vid}", {"name": "pwned"}), ("POST", f"/v1/volumes/{vid}/fork", {}),
                                   ("PUT", f"/v1/volumes/{vid}/files/content?path=/pwned", None)):
                    P(m, p, body)
            ctx.metric("a_volumes_probed", min(2, len(vols)))
            if made:  # give the slot back now, not at the end of the check (the undo stays as a backstop)
                call(ctx, "DELETE", f"/v1/volumes/{made}?missing_ok=true", record=False)

        c, one, _ = call(ctx, "GET", f"/v1/secrets/{sec}")
        if c != 200 or one.get("description") != "giga eval" or one.get("current_gen") != 1:
            P.sev1.append(f"A's secret changed after org B's calls: {c} {show(one, 120)}")
        c, wl, _ = call(ctx, "GET", "/v1/webhooks")
        row = next((w for w in (wl or []) if w.get("id") == wid), None) if isinstance(wl, list) else None
        if not row or "pwned" in str(row.get("url")):
            P.sev1.append(f"A's webhook changed or vanished after org B's calls: {show(row, 120)}")
    P.verdict("account-resource requests")


@check("isolation.org_b_resources_invisible_to_a", "isolation")
def reverse(ctx):
    """The reverse direction: org B's secret and webhook are invisible to and refused for org A."""
    mutating(ctx)
    kb = other_key(ctx)
    with Undo(ctx) as undo:
        sec, _, sb, _ = new_secret(ctx, undo, "isob", ["api.example.com"], key=kb)
        wid, _, _ = new_webhook(ctx, undo, f"https://example.com/{TMP}-isob-{ctx.run_id}", ["sandbox.deleted"], key=kb)
        bad = []
        for m, p, body in (("GET", f"/v1/secrets/{sec}", None), ("DELETE", f"/v1/secrets/{sec}", None),
                           ("POST", f"/v1/secrets/{sec}/versions", {"value": "giga-pwned-value-2"}),
                           ("GET", f"/v1/webhooks/{wid}/deliveries", None), ("DELETE", f"/v1/webhooks/{wid}", None)):
            code, b, _ = call(ctx, m, p, body)
            if code in (200, 201, 202, 204):
                bad.append(f"{m} {p} -> {code}")
            elif code >= 500 or code not in (403, 404):
                bad.append(f"{m} {p} -> {code} (wanted 403|404)")
        if sec in json.dumps(call(ctx, "GET", "/v1/secrets?limit=100")[1]) or wid in json.dumps(call(ctx, "GET", "/v1/webhooks")[1]):
            bad.append("A's lists show B's secret or webhook")
        c, one, _ = call(ctx, "GET", f"/v1/secrets/{sec}", key=kb)
        if c != 200 or one.get("current_gen") != 1:
            bad.append(f"B's secret changed after A's calls ({c})")
        if bad:
            raise Fail("SEVERITY-1 isolation (A -> B): " + "; ".join(bad)[:1200])


def _sweep(ctx, key=None, who="A"):
    """POST /v1/sandboxes/sweep-failed as `who`: the documented {ok, swept, ids, kept} or Fail."""
    code, b, _ = call(ctx, "POST", "/v1/sandboxes/sweep-failed", key=key)
    b = expect(code, b, 200, f"org {who}'s sweep-failed")
    ids, kept = b.get("ids"), b.get("kept")
    if b.get("ok") is not True or not isinstance(ids, list) or not isinstance(kept, list) or b.get("swept") != len(ids):
        raise Fail(f"org {who}'s sweep-failed answer is not {{ok: true, swept: n, ids: [n], kept: [...]}}: {show(b)}")
    return ids, kept


@check("isolation.sweep_failed_own_org_only", "isolation", serial=True)
def sweep_failed_own_org_only(ctx):
    """POST /v1/sandboxes/sweep-failed (the dashboard's "Clear failed") tombstones the CALLER's
    unrestorable failed-start sandboxes and nothing else (sweepFailed.ts: on 2026-08-01 one click
    destroyed 10 sandboxes across 4 orgs). Org A's sandbox is put in failed-start the way any user
    can: its guest powers itself off, the VMM exits and the host reports the death. Then:
      - A asking for all_orgs=true with an org key -> 403 forbidden, and A's box is untouched;
      - org B sweeps -> 200 {ok, swept, ids, kept}: A's box is not among B's ids and still reads
        failed-start, and every row B's answer keeps is B's own;
      - A sweeps -> 200 with A's box among the swept ids (no backup, no stop-snapshot: nothing could
        restore it) or, if it were restorable, among the kept with A's org; every kept row is A's;
        a swept box is gone (404).
    Serial: a sweep tombstones every unrestorable failed-start row of its org, so it must not race
    a parallel check reading its own failed box. Never on prod (it would sweep a real workspace).
    On Dev the host-agent reports the guest's power-off as a warn ch-died event (one a run, non-paging)."""
    mutating(ctx)
    kb = other_key(ctx)
    a_org, b_org = whoami(ctx).get("orgId"), whoami(ctx, key=kb).get("orgId")
    if not a_org or not b_org or a_org == b_org:
        raise Skip(f"needs two different orgs (A {a_org}, B {b_org})")
    sid, _ = ctx.create()
    # sysrq 'o' powers the guest off at once. The exec dies with the VM, so its own answer (a
    # gateway error, typically) is not the contract under test; the sandbox's state is.
    code, _, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/exec", {"cmd": "sync; echo o > /proc/sysrq-trigger", "timeout_ms": 10000},
                         timeout=40, retry_503=False)
    ctx.metric("poweroff_exec_code", code)
    end, st = time.time() + 90, None
    while time.time() < end:
        st = g.state_of(ctx, sid)
        if st not in ("running", None):
            break
        time.sleep(1)
    if st == "running":
        raise Fail(f"{sid}: its guest powered off, yet 90 s later it still reads running (a dead VM shown, and billed, as live)")
    if st != "failed-start":
        raise Skip(f"a guest power-off left the sandbox {st!r}, not failed-start: no failed box to sweep on this target")
    code, b, _ = call(ctx, "POST", "/v1/sandboxes/sweep-failed?all_orgs=true")
    refusal(code, b, 403, "an org key asking sweep-failed for all_orgs=true", want_code="forbidden")
    if g.state_of(ctx, sid) != "failed-start":
        raise Fail(f"a REFUSED all_orgs sweep still changed A's failed box (now {g.state_of(ctx, sid)!r})")
    ids_b, kept_b = _sweep(ctx, key=kb, who="B")
    ctx.metric("b_swept", len(ids_b))
    sev1 = []
    if sid in ids_b:
        sev1.append(f"org B's sweep tombstoned org A's sandbox {sid}")
    foreign = [k for k in kept_b if not isinstance(k, dict) or k.get("org_id") != b_org]
    if foreign:
        sev1.append(f"org B's sweep answer names {len(foreign)} kept row(s) of another org: {show(foreign[:2], 160)}")
    if g.state_of(ctx, sid) != "failed-start":
        sev1.append(f"after org B's sweep, A's failed box reads {g.state_of(ctx, sid)!r}")
    if sev1:
        raise Fail("SEVERITY-1 isolation: " + "; ".join(sev1))
    ids_a, kept_a = _sweep(ctx, who="A")
    ctx.metric("a_swept", len(ids_a))
    ctx.metric("a_kept", len(kept_a))
    foreign = [k for k in kept_a if not isinstance(k, dict) or k.get("org_id") != a_org]
    if foreign:
        raise Fail(f"SEVERITY-1 isolation: org A's sweep answer names kept rows of another org: {show(foreign[:2], 160)}")
    mine = next((k for k in kept_a if k.get("id") == sid), None)
    if mine:
        if not mine.get("reason"):
            raise Fail(f"A's failed box was kept as restorable without a reason: {show(mine)}")
        ctx.note(f"{sid} was kept: {str(mine['reason'])[:120]}")
        return
    if sid not in ids_a:
        raise Fail(f"org A's own unrestorable failed-start sandbox {sid} was neither swept nor kept "
                   f"({len(ids_a)} swept, {len(kept_a)} kept): Clear failed leaves it behind")
    code, gb, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", timeout=20)
    if code != 404 and (gb or {}).get("state") != "deleted":
        raise Fail(f"a swept sandbox still answers GET -> {code} state={(gb or {}).get('state')!r}")
