"""A PUT the server refuses before reading its body is retried like the refusal it was.

Lane 2026-11-19: the CP answered files.deep.atomic_writes' 16 MiB atomic upload with a 429 in 205 ms
(the org's write budget, spent by parallel creates) and closed while the client was still sending.
urllib reports that as a broken pipe, so _http saw HTTP 0, never the 429 it already retries, and two
PR heads failed on the harness. A real socket server stands in for the CP: it reads only the request
line and headers, answers 429, and resets the connection.
"""
import socket
import struct
import threading
import unittest
from unittest.mock import patch

import checks_deep_files as c

BODY = b"x" * (8 << 20)   # far past the socket buffers, so the send must break


class RefusingServer:
    """Answers the first `refuse` connections with 429 + reset after the headers; then reads the body and answers 200."""

    def __init__(self, refuse):
        self.refuse, self.seen, self.whole = refuse, 0, []
        self.sock = socket.socket()
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(8)
        self.port = self.sock.getsockname()[1]
        threading.Thread(target=self.serve, daemon=True).start()

    def serve(self):
        while True:
            try:
                conn, _ = self.sock.accept()
            except OSError:
                return
            with conn:
                head = b""
                while b"\r\n\r\n" not in head:
                    chunk = conn.recv(65536)
                    if not chunk:
                        break
                    head += chunk
                self.seen += 1
                if self.seen <= self.refuse:
                    conn.sendall(b"HTTP/1.1 429 Too Many Requests\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
                    conn.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0))   # RST, body unread
                    continue
                hdr, _, rest = head.partition(b"\r\n\r\n")
                n = int([l.split(b":")[1] for l in hdr.split(b"\r\n") if l.lower().startswith(b"content-length")][0])
                while len(rest) < n:
                    chunk = conn.recv(1 << 20)
                    if not chunk:
                        break
                    rest += chunk
                self.whole.append(len(rest))
                conn.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"ok\":true}")

    def close(self):
        self.sock.close()


class T:
    def __init__(self, port):
        self.api, self.key = f"http://127.0.0.1:{port}", "k"


class Ctx:
    def __init__(self, port):
        self.t, self.calls = T(port), []


def run(server, method="PUT", data=BODY, attempts=5):
    ctx = Ctx(server.port)
    with patch.object(c.core, "request_timeout", lambda ctx, m, t, guard=None: t), \
         patch.object(c.core, "request_pause", lambda ctx, s, guard=None: None):
        code, body, _, _ = c._http(ctx, method, "/v1/sandboxes/sbx_t/files/atomic?path=/root/a", data=data,
                                   headers={"Content-Type": "application/octet-stream"}, attempts=attempts)
    return code, body, ctx


class PutRefusedBeforeRead(unittest.TestCase):
    def test_a_refused_upload_is_sent_again_and_lands_whole(self):
        s = RefusingServer(refuse=1)
        try:
            code, body, ctx = run(s)
        finally:
            s.close()
        self.assertEqual(code, 200, body)
        self.assertEqual(s.seen, 2)
        self.assertEqual(s.whole, [len(BODY)])
        self.assertEqual(ctx.calls, [("PUT", "/v1/sandboxes/sbx_t/files/atomic", 200)])

    def test_a_server_that_always_refuses_still_fails_after_the_attempts(self):
        s = RefusingServer(refuse=99)
        try:
            code, _, _ = run(s, attempts=3)
        finally:
            s.close()
        self.assertEqual(code, 0)
        self.assertEqual(s.seen, 3)

    def test_a_single_attempt_oracle_gets_exactly_one(self):
        s = RefusingServer(refuse=99)
        try:
            code, _, _ = run(s, attempts=1)
        finally:
            s.close()
        self.assertEqual(code, 0)
        self.assertEqual(s.seen, 1)

    def test_only_a_put_with_a_body_is_retried_on_a_broken_send(self):
        self.assertTrue(c._refused_before_read("PUT", b"x", BrokenPipeError()))
        self.assertTrue(c._refused_before_read("put", b"x", ConnectionResetError()))
        self.assertFalse(c._refused_before_read("POST", b"x", BrokenPipeError()))
        self.assertFalse(c._refused_before_read("PUT", None, BrokenPipeError()))
        self.assertFalse(c._refused_before_read("PUT", b"x", TimeoutError()))
        self.assertFalse(c._refused_before_read("PUT", b"x", None))


if __name__ == "__main__":
    unittest.main()
