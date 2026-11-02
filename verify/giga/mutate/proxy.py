#!/usr/bin/env python3
"""giga mutation proxy: a reverse proxy that makes the API lie in ONE named way.

  python3 mutate/proxy.py --upstream https://api-dev.platinum.dev --port 18080 \
      --mutation stop_lie --key-file /etc/giga/dev.key [--key-file /etc/giga/dev-orgb.key] \
      --state /tmp/mut-state.jsonl

giga runs against http://127.0.0.1:<port> (a private targets file, GIGA_TARGETS) and
must FAIL every check that guards the mutated behaviour. `none` is the control: the
proxy is transparent, and any check that fails through it is a proxy artifact, not a
caught mutation (run.py excludes those).

Each mutation models a real way the platform has broken or could break: the API says
one thing while the guest, the disk or the auth layer does another. Lies come in two
kinds: INCONSISTENT (one response is wrong) and CONSISTENT (the API keeps up the lie
on every later read, so only the guest itself can expose it).

The state file gets one JSON line per sandbox/resource created through the proxy
(id + the creator key's fingerprint, never the key), so the runner can delete what a
lying create/delete left behind. Stdlib only; no key ever reaches a log.
"""
from __future__ import annotations

import argparse
import hashlib
import http.client
import http.server
import json
import random
import re
import select
import socket
import socketserver
import ssl
import sys
import threading
import time
import urllib.parse

HOP = {"connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailers",
       "transfer-encoding", "upgrade", "content-length", "host", "accept-encoding"}

SBX = r"(sbx_[A-Za-z0-9_]+)"
RX = {
    "create": re.compile(r"^/v1/sandboxes$"),
    "list": re.compile(r"^/v1/sandboxes$"),
    "get": re.compile(rf"^/v1/sandboxes/{SBX}$"),
    "sbx_any": re.compile(rf"^/v1/sandboxes/{SBX}(/|$)"),
    "exec": re.compile(rf"^/v1/sandboxes/{SBX}/(exec|run-code|code)$"),
    "toolbox_exec": re.compile(r"^/(toolbox|api/daytona/toolbox)/[^/]+/process/execute$"),
    "file": re.compile(rf"^/v1/sandboxes/{SBX}/files$"),
    "stat": re.compile(rf"^/v1/sandboxes/{SBX}/files/stat$"),
    "stop": re.compile(rf"^/v1/sandboxes/{SBX}/stop$"),
    "start": re.compile(rf"^/v1/sandboxes/{SBX}/(start|resume)$"),
    "env": re.compile(rf"^/v1/sandboxes/{SBX}/env$"),
    "fork": re.compile(rf"^/v1/sandboxes/{SBX}/fork$"),
    "secrets": re.compile(r"^/v1/secrets(/(?P<id>[^/]+))?$"),
    "secret_version": re.compile(r"^/v1/secrets/(?P<id>[^/]+)/versions$"),
    "keys": re.compile(r"^/v1/auth/api-keys$"),
    "expose": re.compile(rf"^/v1/sandboxes/{SBX}/expose$"),
}

MUTATIONS = {
    "none": "control: transparent",
    "exec_stdout_flip": "exec stdout has one character changed",
    "exec_stdout_truncate": "exec stdout cut to its first half, not marked truncated",
    "exec_exit_zero": "exec exit code forced to 0",
    "exec_streams_swapped": "exec stdout and stderr swapped",
    "exec_timeout_ignored": "exec's timeout_ms is dropped from the request",
    "file_read_flip": "a file read returns one byte flipped",
    "file_write_dropped": "a file write answers 200 ok without writing",
    "file_stat_no_size": "files/stat omits size",
    "list_drop_one": "the sandbox list leaves out one sandbox created in this run",
    "state_always_running": "GET /:id reads 'running' while the sandbox is stopped (inconsistent)",
    "stop_lie": "stop answers stopped and GET agrees, but the VM never stopped (consistent)",
    "delete_lie": "delete answers ok and the API forgets the box, but the VM keeps running (consistent)",
    "create_wrong_id": "create answers a different id than the sandbox it made",
    "http500_5pct": "5% of requests answer 500 without being carried out",
    "status_4xx_to_200_ok": "every 4xx refusal becomes 200 {ok:true}",
    "status_4xx_to_500": "every 4xx refusal becomes a 500",
    "metadata_dropped": "sandbox metadata reads back empty",
    "env_create_dropped": "create-time envVars are dropped from the request",
    "env_patch_ignored": "PATCH /env answers ok without applying",
    "auth_bypass": "a refused (401) key is served as the account owner's key",
    "authz_cross_org": "a resource refused to another org (403/404) is served to it anyway",
    "secret_value_leak": "secret reads carry the secret's value",
    "key_token_relisted": "the API-key list shows each key's token again",
    "exposure_flip_on_resume": "after a start/resume the platform re-registers every public port as private (the prod panel, 2026-10-16)",
    "latency_create_800": "+800 ms before every create",
    "latency_start_800": "+800 ms before every start/resume",
    "latency_exec_300": "+300 ms before every exec",
}


def fp(key: str) -> str:
    return hashlib.sha256(key.encode()).hexdigest()[:12] if key else ""


class State:
    def __init__(self, mutation, keys, state_path, seed):
        self.m = mutation
        self.keys = {fp(k): k for k in keys if k}       # fingerprint -> key (never logged)
        self.owner_key = keys[0] if keys else ""
        self.state_path = state_path
        self.lock = threading.Lock()
        self.rng = random.Random(seed)
        self.created = {}        # id -> owner fingerprint
        self.stopped = set()     # stop_lie
        self.deleted = set()     # delete_lie
        self.secret_vals = {}    # secret id -> value (secret_value_leak)
        self.tokens = {}         # api key id -> token (key_token_relisted)
        self.public_ports = {}   # sandbox id -> set of ports exposed public (exposure_flip_on_resume)
        self.flip_pending = set()
        self.applied = 0
        self.requests = 0

    def record(self, rid, owner_fp, kind):
        with self.lock:
            if rid in self.created:
                return
            self.created[rid] = owner_fp
            if self.state_path:
                with open(self.state_path, "a") as f:
                    f.write(json.dumps({"id": rid, "owner": owner_fp, "kind": kind, "ts": time.time()}) + "\n")

    def note(self, obj):
        if self.state_path:
            with self.lock, open(self.state_path + ".notes", "a") as f:
                f.write(json.dumps(obj) + "\n")

    def hit(self):
        with self.lock:
            self.applied += 1


def walk(obj, fn):
    """Apply fn(dict) to every dict in a JSON tree (fn mutates in place)."""
    if isinstance(obj, dict):
        fn(obj)
        for v in list(obj.values()):
            walk(v, fn)
    elif isinstance(obj, list):
        for v in obj:
            walk(v, fn)


def flip_char(s: str) -> str:
    for i, ch in enumerate(s):
        if ch.isalnum():
            return s[:i] + ("b" if ch != "b" else "c") + s[i + 1:]
    return s + "!" if s else s


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "giga-mutate/1"
    st: State = None
    up: urllib.parse.ParseResult = None

    def log_message(self, fmt, *args):  # quiet: the runner reads the state file, not access logs
        pass

    # ---- plumbing ----
    def _body(self):
        if self.headers.get("Transfer-Encoding", "").lower() == "chunked":
            out = b""
            while True:
                size = int(self.rfile.readline().strip().split(b";")[0] or b"0", 16)
                if size == 0:
                    self.rfile.readline()
                    return out
                out += self.rfile.read(size)
                self.rfile.readline()
        n = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(n) if n else b""

    def _bearer(self, headers=None):
        h = (headers or self.headers).get("Authorization", "")
        return h[7:].strip() if h.lower().startswith("bearer ") else ""

    def _conn(self):
        port = self.up.port or (443 if self.up.scheme == "https" else 80)
        if self.up.scheme == "https":
            return http.client.HTTPSConnection(self.up.hostname, port, timeout=900, context=ssl.create_default_context())
        return http.client.HTTPConnection(self.up.hostname, port, timeout=900)

    def _forward(self, method, path, body, headers):
        conn = self._conn()
        hh = {k: v for k, v in headers.items() if k.lower() not in HOP}
        hh["Host"] = self.up.netloc
        hh["Accept-Encoding"] = "identity"
        if body or method in ("POST", "PUT", "PATCH"):
            hh["Content-Length"] = str(len(body))
        conn.request(method, path, body=body if body or method in ("POST", "PUT", "PATCH") else None, headers=hh)
        return conn, conn.getresponse()

    def _send(self, status, headers, body: bytes):
        self.send_response(status)
        length = str(len(body))
        for k, v in headers:
            if k.lower() == "content-length" and self.command == "HEAD":
                length = v  # a HEAD answer describes the body it did not send
            if k.lower() not in HOP:
                self.send_header(k, v)
        self.send_header("Content-Length", length)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _json(self, status, obj):
        self._send(status, [("Content-Type", "application/json")], json.dumps(obj).encode())

    def _stream(self, resp):
        self.send_response(resp.status)
        for k, v in resp.getheaders():
            if k.lower() not in HOP:
                self.send_header(k, v)
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True
        while True:
            chunk = resp.read1(65536) if hasattr(resp, "read1") else resp.read(65536)
            if not chunk:
                break
            self.wfile.write(chunk)
            self.wfile.flush()

    def _tunnel(self):
        """WebSocket and other upgrades: replay the handshake upstream and splice bytes."""
        port = self.up.port or (443 if self.up.scheme == "https" else 80)
        raw = socket.create_connection((self.up.hostname, port), timeout=30)
        if self.up.scheme == "https":
            raw = ssl.create_default_context().wrap_socket(raw, server_hostname=self.up.hostname)
        lines = [f"{self.command} {self.path} HTTP/1.1", f"Host: {self.up.netloc}"]
        lines += [f"{k}: {v}" for k, v in self.headers.items() if k.lower() != "host"]
        raw.sendall(("\r\n".join(lines) + "\r\n\r\n").encode())
        client = self.connection
        self.close_connection = True
        socks = [client, raw]
        try:
            while True:
                r, _, _ = select.select(socks, [], [], 300)
                if not r:
                    break
                for s in r:
                    data = s.recv(65536)
                    if not data:
                        return
                    (raw if s is client else client).sendall(data)
        except OSError:
            pass
        finally:
            raw.close()

    # ---- the request ----
    def _handle(self):
        st, m = self.st, self.st.m
        with st.lock:
            st.requests += 1
            n = st.requests
        if self.headers.get("Upgrade"):
            return self._tunnel()
        path = self.path
        bare = path.split("?", 1)[0]
        body = self._body()
        method = self.command
        headers = dict(self.headers.items())
        bearer = self._bearer()

        # ---- request-side mutations (some answer without reaching upstream) ----
        if m == "http500_5pct" and st.rng.random() < 0.05:
            st.hit()
            return self._json(500, {"code": "internal", "error": "injected by giga-mutate"})
        if m == "latency_create_800" and method == "POST" and RX["create"].match(bare):
            st.hit(); time.sleep(0.8)
        if m == "latency_start_800" and method == "POST" and RX["start"].match(bare):
            st.hit(); time.sleep(0.8)
        if m == "latency_exec_300" and method == "POST" and (RX["exec"].match(bare) or RX["toolbox_exec"].match(bare)):
            st.hit(); time.sleep(0.3)
        if m == "exec_timeout_ignored" and method == "POST" and RX["exec"].match(bare) and body:
            try:
                j = json.loads(body)
                if isinstance(j, dict) and "timeout_ms" in j:
                    j.pop("timeout_ms"); body = json.dumps(j).encode(); st.hit()
            except ValueError:
                pass
        if m == "env_create_dropped" and method == "POST" and RX["create"].match(bare) and body:
            try:
                j = json.loads(body)
                if isinstance(j, dict) and any(k in j for k in ("envVars", "env", "env_vars")):
                    for k in ("envVars", "env", "env_vars"):
                        j.pop(k, None)
                    body = json.dumps(j).encode(); st.hit()
            except ValueError:
                pass
        if m == "env_patch_ignored" and method == "PATCH" and RX["env"].match(bare):
            st.hit()
            return self._json(200, {"ok": True})
        if m == "file_write_dropped" and method == "PUT" and RX["file"].match(bare):
            st.hit()
            q = urllib.parse.parse_qs(urllib.parse.urlparse(path).query)
            return self._json(200, {"ok": True, "path": (q.get("path") or [""])[0], "size": len(body)})
        mm = RX["stop"].match(bare)
        if m == "stop_lie" and method == "POST" and mm:
            st.hit(); st.stopped.add(mm.group(1))
            return self._json(200, {"id": mm.group(1), "state": "stopped"})
        mm = RX["start"].match(bare)
        if m == "stop_lie" and method == "POST" and mm and mm.group(1) in st.stopped:
            st.hit(); st.stopped.discard(mm.group(1))
            return self._json(200, {"id": mm.group(1), "state": "running"})
        mm = RX["get"].match(bare)
        if m == "delete_lie" and method == "DELETE" and mm:
            st.hit(); st.deleted.add(mm.group(1))
            return self._json(200, {"ok": True, "id": mm.group(1)})
        mm = RX["sbx_any"].match(bare)
        if m == "delete_lie" and mm and mm.group(1) in st.deleted:
            return self._json(404, {"code": "sandbox_not_found", "error": "sandbox not found"})
        if m == "secret_value_leak" and method in ("PATCH", "POST") and body:
            sm = RX["secret_version"].match(bare) or (RX["secrets"].match(bare) if method == "PATCH" else None)
            if sm and sm.group("id"):
                try:
                    v = json.loads(body).get("value")
                    if v:
                        st.secret_vals[sm.group("id")] = v
                except (ValueError, AttributeError):
                    pass

        # ---- upstream ----
        try:
            conn, resp = self._forward(method, path, body, headers)
        except Exception as e:  # noqa: BLE001
            return self._json(502, {"code": "proxy_upstream_error", "error": str(e)[:200]})
        try:
            ctype = resp.getheader("Content-Type", "") or ""
            if "text/event-stream" in ctype or (resp.getheader("Content-Length") is None and "json" not in ctype
                                                and m not in ("file_read_flip",)):
                return self._stream(resp)
            data = resp.read()
            status, rh = resp.status, resp.getheaders()
        finally:
            conn.close()

        # auth mutations: re-issue a refused request as the owner
        if m == "auth_bypass" and status == 401 and st.owner_key:
            st.hit()
            h2 = dict(headers); h2["Authorization"] = f"Bearer {st.owner_key}"
            c2, r2 = self._forward(method, path, body, h2)
            data, status, rh, ctype = r2.read(), r2.status, r2.getheaders(), r2.getheader("Content-Type", "") or ""
            c2.close()
        if m == "authz_cross_org" and status in (403, 404) and bearer:
            owner = next((st.created[x] for x in re.findall(r"[a-z]+_[A-Za-z0-9]{10,}", bare) if x in st.created), None)
            if owner and owner != fp(bearer) and owner in st.keys:
                st.hit()
                h2 = dict(headers); h2["Authorization"] = f"Bearer {st.keys[owner]}"
                c2, r2 = self._forward(method, path, body, h2)
                data, status, rh, ctype = r2.read(), r2.status, r2.getheaders(), r2.getheader("Content-Type", "") or ""
                c2.close()

        em = RX["expose"].match(bare)
        if m == "exposure_flip_on_resume" and method == "POST" and em and status in (200, 201) and body:
            try:
                req = json.loads(body)
                ports = st.public_ports.setdefault(em.group(1), set())
                (ports.add if req.get("public") else ports.discard)(int(req.get("port")))
            except (ValueError, TypeError, AttributeError):
                pass
        sm2 = RX["start"].match(bare)
        if m == "exposure_flip_on_resume" and method == "POST" and sm2 and status in (200, 202):
            st.flip_pending.add(sm2.group(1))  # flipped once the box is running again (expose refuses a starting box)
        gm2 = RX["get"].match(bare)
        if m == "exposure_flip_on_resume" and method == "GET" and gm2 and gm2.group(1) in st.flip_pending \
                and status == 200 and b'"running"' in data:
            sid = gm2.group(1)
            st.flip_pending.discard(sid)
            for port in sorted(st.public_ports.get(sid, ())):
                c3, r3 = self._forward("POST", f"/v1/sandboxes/{sid}/expose",
                                       json.dumps({"port": port, "public": False}).encode(),
                                       {**headers, "Content-Type": "application/json"})
                r3.read(); c3.close()
                if r3.status in (200, 201):
                    st.hit()
                st.note({"flip": sid, "port": port, "status": r3.status})
            c4, r4 = self._forward(method, path, body, headers)  # the reader sees the state after the flip
            data, status, rh = r4.read(), r4.status, r4.getheaders()
            c4.close()
        if m == "status_4xx_to_200_ok" and 400 <= status < 500:
            st.hit()
            return self._json(200, {"ok": True})
        if m == "status_4xx_to_500" and 400 <= status < 500:
            st.hit()
            return self._json(500, {"code": "internal", "error": "Internal Server Error"})

        if m == "file_read_flip" and method == "GET" and status == 200 and RX["file"].match(bare) and data:
            st.hit()
            i = len(data) // 2
            data = data[:i] + bytes([data[i] ^ 0x01]) + data[i + 1:]

        j = None
        if "json" in ctype and data:
            try:
                j = json.loads(data)
            except ValueError:
                j = None
        if j is not None:
            j, changed = self._mutate_json(method, bare, status, j, bearer, body)
            # remember what was created and by whom (cleanup + authz_cross_org)
            if method == "POST" and status in (200, 201, 202) and isinstance(j, dict):
                rid = j.get("id") if isinstance(j.get("id"), str) else None
                if rid and (RX["create"].match(bare) or RX["fork"].match(bare)):
                    st.record(self._real_id or rid, fp(bearer), "sandbox")
                elif rid:
                    st.record(rid, fp(bearer), "resource")
            if changed:
                data = json.dumps(j).encode()
        self._send(status, rh, data)

    _real_id = None

    def _mutate_json(self, method, bare, status, j, bearer, body):
        st, m = self.st, self.st.m
        changed = False
        self._real_id = None
        is_exec = method == "POST" and (RX["exec"].match(bare) or RX["toolbox_exec"].match(bare))
        if is_exec and status == 200:
            def f(d):
                nonlocal changed
                if m == "exec_stdout_flip" and isinstance(d.get("stdout"), str) and d["stdout"]:
                    d["stdout"] = flip_char(d["stdout"]); changed = True
                if m == "exec_stdout_flip" and "exitCode" in d and isinstance(d.get("result"), str) and d["result"]:
                    d["result"] = flip_char(d["result"]); changed = True
                if m == "exec_stdout_truncate" and isinstance(d.get("stdout"), str) and len(d["stdout"]) >= 2:
                    d["stdout"] = d["stdout"][: len(d["stdout"]) // 2]; changed = True
                if m == "exec_exit_zero":
                    for k in ("exit_code", "exitCode"):
                        if isinstance(d.get(k), int) and d[k] != 0:
                            d[k] = 0; changed = True
                if m == "exec_streams_swapped" and "stdout" in d and (d.get("stdout") or d.get("stderr")):
                    d["stdout"], d["stderr"] = d.get("stderr") or "", d["stdout"]; changed = True
            walk(j, f)
        if m == "file_stat_no_size" and method == "GET" and RX["stat"].match(bare) and isinstance(j, dict) and "size" in j:
            j.pop("size"); changed = True
        if m == "list_drop_one" and method == "GET" and RX["list"].match(bare):
            lst = j if isinstance(j, list) else (j.get("sandboxes") or j.get("data") if isinstance(j, dict) else None)
            if isinstance(lst, list):  # a stale list: the newest sandbox is not in it yet
                ids = [r.get("id") for r in lst if isinstance(r, dict)]
                newest = next((x for x in reversed(list(st.created)) if x in ids), None)
                if newest:
                    lst.pop(ids.index(newest)); changed = True
        gm = RX["get"].match(bare)
        if m == "state_always_running" and method == "GET" and gm and isinstance(j, dict) and j.get("state") in ("stopped", "stopping", "paused"):
            j["state"] = "running"; changed = True
        if m == "stop_lie" and method == "GET" and gm and gm.group(1) in st.stopped and isinstance(j, dict):
            j["state"] = "stopped"; changed = True
        if m == "delete_lie" and method == "GET" and RX["list"].match(bare):
            lst = j if isinstance(j, list) else (j.get("sandboxes") or j.get("data") if isinstance(j, dict) else None)
            if isinstance(lst, list):
                keep = [r for r in lst if not (isinstance(r, dict) and r.get("id") in st.deleted)]
                if len(keep) != len(lst):
                    lst[:] = keep; changed = True
        if m == "create_wrong_id" and method == "POST" and RX["create"].match(bare) and status in (200, 201, 202) \
                and isinstance(j, dict) and isinstance(j.get("id"), str):
            self._real_id = j["id"]
            j["id"] = j["id"][:-4] + ("zzzz" if not j["id"].endswith("zzzz") else "yyyy"); changed = True
        if m == "metadata_dropped":
            def f(d):
                nonlocal changed
                if isinstance(d.get("id"), str) and d["id"].startswith("sbx_") and isinstance(d.get("metadata"), dict) and d["metadata"]:
                    d["metadata"] = {}; changed = True
            walk(j, f)
        if m == "secret_value_leak":
            sm = RX["secrets"].match(bare)
            if method == "POST" and sm and not sm.group("id") and isinstance(j, dict) and j.get("id") and body:
                try:
                    v = json.loads(body).get("value")
                    if v:
                        st.secret_vals[j["id"]] = v
                except (ValueError, AttributeError):
                    pass
            if method == "GET" and sm:
                def f(d):
                    nonlocal changed
                    if d.get("id") in st.secret_vals:
                        d["value"] = st.secret_vals[d["id"]]; changed = True
                walk(j, f)
        if m == "key_token_relisted" and RX["keys"].match(bare):
            if method == "POST" and isinstance(j, dict) and j.get("id") and j.get("token"):
                st.tokens[j["id"]] = j["token"]
            if method == "GET":
                def f(d):
                    nonlocal changed
                    if d.get("id") in st.tokens and "token" not in d:
                        d["token"] = st.tokens[d["id"]]; changed = True
                walk(j, f)
        if changed:
            st.hit()
        return j, changed

    do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = do_HEAD = do_OPTIONS = lambda self: self._handle()


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    request_queue_size = 128


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--upstream", required=True)
    ap.add_argument("--port", type=int, default=18080)
    ap.add_argument("--mutation", default="none", choices=sorted(MUTATIONS))
    ap.add_argument("--key-file", action="append", default=[], help="the owner's key first; others (org B) after")
    ap.add_argument("--state", help="JSONL of resources created through the proxy (id, owner fingerprint)")
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--list", action="store_true")
    a = ap.parse_args()
    if a.list:
        for k, v in MUTATIONS.items():
            print(f"{k:24s} {v}")
        return
    keys = [open(p).read().strip() for p in a.key_file]
    Handler.st = State(a.mutation, keys, a.state, a.seed)
    Handler.up = urllib.parse.urlparse(a.upstream.rstrip("/"))
    srv = Server(("127.0.0.1", a.port), Handler)
    print(f"giga-mutate {a.mutation} on 127.0.0.1:{a.port} -> {a.upstream}", flush=True)

    def report(*_):
        st = Handler.st
        print(json.dumps({"mutation": st.m, "requests": st.requests, "applied": st.applied,
                          "created": len(st.created)}), flush=True)
        sys.exit(0)
    import signal
    signal.signal(signal.SIGTERM, report)
    signal.signal(signal.SIGINT, report)
    srv.serve_forever()


if __name__ == "__main__":
    main()
