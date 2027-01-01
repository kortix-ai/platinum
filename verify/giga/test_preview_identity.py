"""Loopback-only preview identity boundaries; no platform/edge certification.

Run from verify/giga: python3 -m unittest test_preview_identity
Pressure smoke: python3 -m unittest test_preview_identity.PreviewIdentity.test_real_guest_workers_under_local_pressure
"""
import base64
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import struct
import sys
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import checks_continuity as cc
import checks_deep_network as nw
import core


def victim():
    ctx = SimpleNamespace(t=core.Target(name="offline", api="http://127.0.0.1", key="unused"), run_id="same-run")
    v = cc.Preview(ctx)
    v.nw, v.http, v.ws, v.closes = nw, [], {k: [] for k in range(4)}, []
    return v


class Loopback:
    def __init__(self, handler):
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.url = f"http://127.0.0.1:{self.server.server_port}"

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *args):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(3)


def guest(mark):
    # Load the actual guest handler without its command-line server entry point.
    source, entry, _ = nw.SRV.partition('\nif MODE == "tcp":')
    if not entry:
        raise AssertionError("guest server entry point changed")
    namespace = {}
    with patch.object(sys, "argv", ["giga_srv.py", "http", "0", mark]):
        exec(source, namespace)
    return Loopback(namespace["H"])


class IndependentApp(Loopback):
    """Independent wire peer: never calls the production response/echo code."""
    def __init__(self, mark, fault=None):
        self.mark, self.fault, self.requests = mark.encode(), fault, []
        self.saved_http, self.saved_ws, self.closed_once = None, None, False
        owner = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                pass

            def frame(self, op, data):
                size = len(data)
                header = bytes([0x80 | op, size]) if size < 126 else bytes([0x80 | op, 126]) + struct.pack(">H", size)
                self.wfile.write(header + data)
                self.wfile.flush()

            def do_GET(self):
                if self.path.split("?", 1)[0] == "/continuity/hello":
                    challenge = self.headers.get("X-Giga-Preview-Challenge", "").encode()
                    owner.requests.append(("http", self.path, challenge))
                    body = b"giga-preview:" + owner.mark + b":" + challenge
                    if owner.fault == "extra":
                        body = b"prefix|" + body + b"|suffix"
                    if owner.fault == "stale":
                        if owner.saved_http is None:
                            owner.saved_http = body
                        body = owner.saved_http
                    if owner.fault == "bad-first" and len(owner.requests) == 1:
                        body = b"wrong"
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                if self.path.split("?", 1)[0] != "/continuity/ws":
                    self.send_error(404)
                    return
                key = self.headers["Sec-WebSocket-Key"]
                accept = base64.b64encode(hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode()
                self.send_response(101)
                self.send_header("Upgrade", "websocket")
                self.send_header("Connection", "Upgrade")
                self.send_header("Sec-WebSocket-Accept", accept)
                self.end_headers()
                self.wfile.flush()
                self.connection.settimeout(3)
                try:
                    while True:
                        header = self.rfile.read(2)
                        if not header:
                            break
                        op, size = header[0] & 15, header[1] & 127
                        if size == 126:
                            size = struct.unpack(">H", self.rfile.read(2))[0]
                        elif size == 127:
                            size = struct.unpack(">Q", self.rfile.read(8))[0]
                        mask = self.rfile.read(4) if header[1] & 128 else None
                        data = self.rfile.read(size)
                        if mask:
                            data = bytes(b ^ mask[i % 4] for i, b in enumerate(data))
                        if op == 10:
                            owner.requests.append(("pong", self.path, data))
                            continue
                        owner.requests.append(("ws", self.path, data))
                        if owner.fault == "close" and not owner.closed_once:
                            owner.closed_once = True
                            self.frame(8, (1012).to_bytes(2, "big") + b"restart")
                            break
                        body = b"giga-preview:" + owner.mark + b":" + data
                        if owner.fault == "echo":
                            body = data
                        if owner.fault == "stale":
                            if owner.saved_ws is None:
                                owner.saved_ws = body
                            body = owner.saved_ws
                        if owner.fault == "control":
                            self.frame(9, b"server-ping")
                            self.frame(10, b"unsolicited-pong")
                        self.frame(1, body)
                except (OSError, ValueError):
                    pass
                self.close_connection = True

        super().__init__(Handler)


class PreviewIdentity(unittest.TestCase):
    def sample(self, v, transport, count=2):
        samples = v.http if transport == "http" else v.ws[0]
        target = v._http_worker if transport == "http" else v._ws_worker
        thread = threading.Thread(target=target, args=(0,), daemon=True)
        thread.start()
        deadline = time.monotonic() + 4
        try:
            while len(samples) < count and time.monotonic() < deadline:
                time.sleep(.005)
        finally:
            v.stop.set()
            thread.join(3)
        self.assertFalse(thread.is_alive(), "worker failed to stop within fixture deadline")
        self.assertGreaterEqual(len(samples), count, samples)
        return [r[2] if transport == "http" else r[1] for r in samples]

    def test_instances_in_one_run_have_distinct_app_identities(self):
        self.assertNotEqual(victim().mark, victim().mark)

    def test_independent_good_http_and_ws_succeed_without_sending_app_identity(self):
        for transport in ("http", "ws"):
            v = victim()
            with self.subTest(transport=transport), IndependentApp(v.mark) as app:
                v.url = app.url + "?token=preserved"
                self.assertEqual(self.sample(v, transport), [True, True])
                requests = [r for r in app.requests if r[0] == transport]
                self.assertNotEqual(requests[0][2], requests[1][2])
                self.assertTrue(all(v.mark.encode() not in r[2] for r in requests))
                self.assertTrue(all(r[1].endswith("?token=preserved") for r in requests))

    def test_other_instance_in_same_run_fails_both_transports(self):
        expected, other = victim(), victim()
        for transport in ("http", "ws"):
            v = victim()
            v.mark = expected.mark
            with self.subTest(transport=transport), guest(other.mark) as app:
                v.url = app.url
                self.assertEqual(self.sample(v, transport, 1), [False])

    def test_http_requires_exact_body_not_marker_substring(self):
        v = victim()
        with IndependentApp(v.mark, "extra") as app:
            v.url = app.url
            self.assertEqual(self.sample(v, "http", 1), [False])

    def test_stale_http_and_ws_replies_fail_after_initial_success(self):
        for transport in ("http", "ws"):
            v = victim()
            with self.subTest(transport=transport), IndependentApp(v.mark, "stale") as app:
                v.url = app.url
                self.assertEqual(self.sample(v, transport), [True, False])
                self.assertTrue(v.slice(0, time.time())["wrong"])

    def test_generic_ws_echo_is_not_app_identity(self):
        v = victim()
        with IndependentApp(v.mark, "echo") as app:
            v.url = app.url
            self.assertEqual(self.sample(v, "ws", 1), [False])

    def test_later_http_success_does_not_erase_wrong_response(self):
        v = victim()
        with IndependentApp(v.mark, "bad-first") as app:
            v.url = app.url
            self.assertEqual(self.sample(v, "http"), [False, True])
            self.assertTrue(v.slice(0, time.time())["wrong"])

    def test_ws_ping_pong_remain_control_frames(self):
        v = victim()
        with IndependentApp(v.mark, "control") as app:
            v.url = app.url
            self.assertEqual(self.sample(v, "ws"), [True, True])
            self.assertIn(("pong", "/continuity/ws", b"server-ping"), app.requests)

    def test_1012_reconnect_is_not_wrong_identity_and_keeps_close_evidence(self):
        v = victim()
        with IndependentApp(v.mark, "close") as app:
            v.url = app.url
            self.assertEqual(self.sample(v, "ws"), [False, True])
            self.assertEqual(v.closes[0][1:], (1012, 0))
            self.assertIsNotNone(v.ws[0][0][3])
            self.assertEqual(v.slice(v.ws[0][0][0] - .01, time.time())["wrong"], [])

    def test_restarting_workers_cannot_accept_prior_client_challenges(self):
        for transport in ("http", "ws"):
            v = victim()
            with self.subTest(transport=transport), IndependentApp(v.mark, "stale") as app:
                v.url = app.url
                self.assertEqual(self.sample(v, transport, 1), [True])
                v.stop.clear()
                self.assertEqual(self.sample(v, transport, 2), [True, False])


    def test_ordinary_guest_http_ws_and_control_contracts_are_unchanged(self):
        with guest("ordinary-app") as app:
            self.assertEqual(nw._edge(app.url + "/hello")[2], b"ordinary-app")
            for path, prefix in (("/ws", b""), ("/continuity/ws", b"giga-preview:ordinary-app:")):
                ws = nw._WS(app.url + path, timeout=2)
                try:
                    self.assertTrue(ws.accept_ok())
                    for payload, op in ((b"plain", 1), (bytes(range(256)), 2), (b"ping", 9)):
                        ws.send(payload, op)
                        self.assertEqual(ws.recv(), (10 if op == 9 else op, payload if op == 9 else prefix + payload))
                    ws.send((1000).to_bytes(2, "big"), 8)
                    self.assertEqual(ws.recv(), (8, b""))
                finally:
                    ws.close()

    def test_real_guest_workers_under_local_pressure(self):
        v = victim()
        pressure_stop = threading.Event()
        with guest(v.mark) as app:
            v.url = app.url
            def pressure():
                while not pressure_stop.is_set():
                    hashlib.sha256(b"p" * (1 << 20)).digest()
                    nw._edge(app.url + "/hello", timeout=2)
            load = [threading.Thread(target=pressure, daemon=True) for _ in range(2)]
            workers = [threading.Thread(target=v._http_worker, args=(k,), daemon=True) for k in range(4)]
            workers += [threading.Thread(target=v._ws_worker, args=(k,), daemon=True) for k in range(4)]
            try:
                for thread in load + workers:
                    thread.start()
                deadline = time.monotonic() + 4
                while (len(v.http) < 8 or any(len(rows) < 2 for rows in v.ws.values())) and time.monotonic() < deadline:
                    time.sleep(.005)
            finally:
                v.stop.set()
                pressure_stop.set()
                for thread in workers + load:
                    thread.join(3)
            self.assertTrue(all(not thread.is_alive() for thread in workers + load))
            self.assertGreaterEqual(len(v.http), 8)
            self.assertTrue(all(len(rows) >= 2 for rows in v.ws.values()))
            self.assertTrue(all(row[2] for row in v.http), v.http)
            self.assertTrue(all(row[1] for rows in v.ws.values() for row in rows), v.ws)
            self.assertEqual(v.closes, [])


if __name__ == "__main__":
    unittest.main()
