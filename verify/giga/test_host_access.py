"""Host-side access and refused-body answers: real loopback sockets, no live target.

Covers the load-lane gaps the pre-prod gate found on 2026-11-02 (FLAKES.md): a two-host target
must run a host command where the box lives, a target's own meta beats the environment, and a
413 the server sends from the headers alone (then closing unread) must reach the check as 413,
not as "no answer"."""
import os
import socket
import threading
import unittest
from unittest import mock

import gutil
from core import Ctx, Fail, Skip, Target


def ctx_with(meta):
    return Ctx(Target("offline", "http://127.0.0.1:9", "not-a-credential", meta=meta), "host-access")


class TargetHostsTests(unittest.TestCase):
    def setUp(self):
        patcher = mock.patch.dict(os.environ, {"TWIN_HOST": "ubuntu@twin", "TWIN_KEY": "/k/twin"})
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_meta_hosts_beat_the_environment(self):
        ctx = ctx_with({"hosts_ssh": [{"host": "ubuntu@a", "key": "/k/a"}, {"host": "ubuntu@b", "key": "/k/b"}],
                        "host_ssh": {"host": "ubuntu@a", "key": "/k/a"}})
        self.assertEqual(gutil.target_hosts(ctx), [("ubuntu@a", "/k/a"), ("ubuntu@b", "/k/b")])

    def test_single_host_meta_then_environment(self):
        self.assertEqual(gutil.target_hosts(ctx_with({"host_ssh": {"host": "ubuntu@a", "key": "/k/a"}})), [("ubuntu@a", "/k/a")])
        self.assertEqual(gutil.target_hosts(ctx_with({})), [("ubuntu@twin", "/k/twin")])
        self.assertEqual(gutil.target_hosts(None), [("ubuntu@twin", "/k/twin")])

    def test_no_access_anywhere_is_a_skip(self):
        with mock.patch.dict(os.environ, {}, clear=True):
            with self.assertRaises(Skip):
                gutil.sandbox_host(ctx_with({}), "sbx_x")


class SandboxHostTests(unittest.TestCase):
    TWO = {"hosts_ssh": [{"host": "ubuntu@a", "key": "/k/a"}, {"host": "ubuntu@b", "key": "/k/b"}]}

    def fake_ssh(self, holder):
        calls = []

        def run(host, key, cmd, timeout):
            calls.append((host, cmd))
            rc = 0 if (cmd.startswith("sudo -n test -d ") and host == holder) or not cmd.startswith("sudo -n test -d ") else 1
            return mock.Mock(returncode=rc, stdout=f"{host}:{cmd}")
        return run, calls

    def test_two_hosts_run_where_the_box_lives(self):
        run, calls = self.fake_ssh("ubuntu@b")
        with mock.patch.object(gutil, "_ssh", run):
            self.assertEqual(gutil.sandbox_host(ctx_with(self.TWO), "sbx_1"), ("ubuntu@b", "/k/b"))
            out = gutil.host_ssh("echo hi", ctx=ctx_with(self.TWO), sid="sbx_1")
        self.assertEqual(out, "ubuntu@b:echo hi")
        # /var/platinum is 0750: an unprivileged test -d finds nothing on any host
        self.assertIn(("ubuntu@a", "sudo -n test -d /var/platinum/data/vms/sbx_1"), calls)

    def test_a_box_on_no_host_fails_rather_than_guessing(self):
        run, _ = self.fake_ssh("ubuntu@nowhere")
        with mock.patch.object(gutil, "_ssh", run):
            with self.assertRaises(Fail):
                gutil.sandbox_host(ctx_with(self.TWO), "sbx_2")

    def test_one_host_needs_no_probe(self):
        run, calls = self.fake_ssh("ubuntu@a")
        with mock.patch.object(gutil, "_ssh", run):
            self.assertEqual(gutil.sandbox_host(ctx_with({"host_ssh": {"host": "ubuntu@a", "key": "/k/a"}}), "sbx_3"), ("ubuntu@a", "/k/a"))
        self.assertEqual(calls, [])


class AdminTokenTests(unittest.TestCase):
    def test_the_targets_own_token_file_first(self):
        d = self.enterContext(__import__("tempfile").TemporaryDirectory())
        path = os.path.join(d, "lane-admin.token")
        with open(path, "w") as f:
            f.write("lane-token\n")
        with mock.patch.dict(os.environ, {"BENCH_ADMIN_TOKEN": "bench-token"}):
            self.assertEqual(gutil.admin_token(ctx_with({"admin_key_file": path})), "lane-token")
            self.assertEqual(gutil.admin_token(ctx_with({})), "bench-token")
            self.assertEqual(gutil.admin_token(), "bench-token")


class EarlyAnswerServer:
    """Answers every request 413 as soon as its headers arrive, then closes without reading the
    body: what the CP does with an oversized block (its Content-Length is over the cap)."""

    def __init__(self):
        self.sock = socket.socket()
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(8)
        self.port = self.sock.getsockname()[1]
        self.done = False
        threading.Thread(target=self.serve, daemon=True).start()

    def serve(self):
        while not self.done:
            try:
                conn, _ = self.sock.accept()
            except OSError:
                return
            buf = b""
            while b"\r\n\r\n" not in buf:
                chunk = conn.recv(4096)
                if not chunk:
                    break
                buf += chunk
            body = b'{"error":"a block is at most 1 MiB","code":"payload_too_large"}'
            conn.sendall(b"HTTP/1.1 413 Payload Too Large\r\nContent-Type: application/json\r\n"
                         b"Content-Length: %d\r\nConnection: close\r\n\r\n%s" % (len(body), body))
            conn.close()  # the body is still unread: the kernel resets the connection

    def close(self):
        self.done = True
        self.sock.close()


class EarlyAnswerTests(unittest.TestCase):
    def test_an_answer_sent_before_the_body_was_read_is_the_answer(self):
        srv = EarlyAnswerServer()
        self.addCleanup(srv.close)
        url = f"http://127.0.0.1:{srv.port}/v1/volumes/v/files/upload/u/blocks/x"
        body = os.urandom(16 * 1024 * 1024)  # far past the socket buffers: the send is cut off
        for _ in range(5):
            code, raw = gutil._raw_once(None, "PUT", url, body, {"Content-Type": "application/octet-stream"}, 20, False, True)
            self.assertEqual(code, 413, raw[:200])
            self.assertIn(b"payload_too_large", raw)

    def test_a_reset_without_any_answer_stays_no_answer(self):
        s = socket.socket()
        s.bind(("127.0.0.1", 0))
        s.listen(1)
        port = s.getsockname()[1]

        def reset_all():
            for _ in range(2):
                try:
                    conn, _ = s.accept()
                except OSError:
                    return
                conn.recv(1024)
                conn.close()
        threading.Thread(target=reset_all, daemon=True).start()
        self.addCleanup(s.close)
        code, _ = gutil._raw_once(None, "PUT", f"http://127.0.0.1:{port}/x", os.urandom(8 * 1024 * 1024), {}, 10, False, True)
        self.assertEqual(code, 0)


if __name__ == "__main__":
    unittest.main()
