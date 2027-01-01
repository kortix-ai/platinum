"""Offline oracles for db.global_breaker_recovers' relay (checks_db_global_breaker_recovers.RELAY), which stands between
a copy of the control plane and its global database: the copy's PT_DATABASE_URL_GLOBAL names the relay with the
database's own login, bytes pass both ways, and while CUT is set it holds what it has and answers no new link, as a
firewall that drops packets does; once CUT is cleared what it held arrives. Also: with_copy hands the box the relay
and a lifetime long enough for the check, and waits for it. No host, no database: a local echo server stands in."""
import json
import socket
import sys
import threading
import time
import unittest
import urllib.parse
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import checks_db_global_breaker_recovers as gbr  # noqa: E402
import cp_copy  # noqa: E402


class Ended(Exception):
    pass


def _end(why):
    raise Ended(why)


def echo_server():
    s = socket.create_server(("127.0.0.1", 0))

    def serve():
        while True:
            try:
                c, _ = s.accept()
            except OSError:
                return

            def one(c=c):
                try:
                    while True:
                        x = c.recv(65536)
                        if not x:
                            return
                        c.sendall(x)
                except OSError:
                    pass
            threading.Thread(target=one, daemon=True).start()
    threading.Thread(target=serve, daemon=True).start()
    return s


def relay(url, port=1, health=2):
    ns = {"env": {"DATABASE_URL": url}, "urllib": urllib, "time": time, "end": _end, "port": port, "health": health}
    exec(gbr.RELAY, ns)
    return ns


def answer(sock, timeout):
    sock.settimeout(timeout)
    try:
        return sock.recv(100)
    except socket.timeout:
        return None


class Relay(unittest.TestCase):
    def setUp(self):
        self.up = echo_server()
        self.addCleanup(self.up.close)
        self.port = self.up.getsockname()[1]

    def test_url_keeps_login_path_and_query(self):
        ns = relay(f"postgres://u:p%40ss@127.0.0.1:{self.port}/platinum?sslmode=disable")
        g = urllib.parse.urlsplit(ns["env"]["PT_DATABASE_URL_GLOBAL"])
        self.assertEqual((g.scheme, g.username, g.password, g.hostname, g.path, g.query),
                         ("postgres", "u", "p%40ss", "127.0.0.1", "/platinum", "sslmode=disable"))
        self.assertNotEqual(g.port, self.port)
        self.assertNotEqual(ns["env"]["PT_DATABASE_URL_GLOBAL"], ns["env"]["DATABASE_URL"])   # so GLOBAL_DB_IS_SEPARATE

    def test_no_host_ends_the_run(self):
        with self.assertRaises(Ended):
            relay("postgres:///platinum?host=/run/postgresql")

    def test_passes_holds_while_cut_then_delivers(self):
        ns = relay(f"postgresql://u@127.0.0.1:{self.port}/db")
        to = ("127.0.0.1", urllib.parse.urlsplit(ns["env"]["PT_DATABASE_URL_GLOBAL"]).port)
        a = socket.create_connection(to, timeout=5)
        self.addCleanup(a.close)
        a.sendall(b"ping")
        self.assertEqual(answer(a, 5), b"ping")

        ns["CUT"].set()
        a.sendall(b"held")
        self.assertIsNone(answer(a, 0.6))             # a link it holds: nothing passes
        b = socket.create_connection(to, timeout=5)   # a new link: taken, never answered
        self.addCleanup(b.close)
        b.sendall(b"new")
        self.assertIsNone(answer(b, 0.6))
        time.sleep(0.2)
        self.assertEqual(len(ns["_parked"]), 1)

        ns["CUT"].clear()
        self.assertEqual(answer(a, 5), b"held")       # what it held arrives, as after a blip
        c = socket.create_connection(to, timeout=5)   # and new links pass again
        self.addCleanup(c.close)
        c.sendall(b"again")
        self.assertEqual(answer(c, 5), b"again")

    def test_never_takes_the_copys_ports(self):
        real = socket.create_server
        # The first port the kernel hands out is declared the copy's: the relay must bind again.
        probe = real(("127.0.0.1", 0))
        first = probe.getsockname()[1]
        probe.close()
        with patch.object(socket, "create_server", side_effect=[real(("127.0.0.1", first)), real(("127.0.0.1", 0))]):
            ns = relay(f"postgres://u@127.0.0.1:{self.port}/db", port=first, health=-1)
        self.assertNotEqual(urllib.parse.urlsplit(ns["env"]["PT_DATABASE_URL_GLOBAL"]).port, first)
        ns["_lsn"].close()

    def test_drive_compiles(self):
        compile(gbr.DRIVE, "drive", "exec")
        compile(gbr.RELAY, "relay", "exec")


class OutboxCleanup(unittest.TestCase):
    def test_removes_only_this_runs_mint_rows(self):
        cmds = []

        def cp_run(_ctx, cmd, timeout=120, check=False, stdin=None):
            cmds.append(cmd)
            return "1\n1\n"
        with patch.object(gbr, "cp_run", cp_run):
            n = gbr._drop_outbox_rows(SimpleNamespace(), "giga-gdb-20261231T000242-aea183")
        self.assertEqual(n, 2)
        self.assertIn("DELETE FROM audit_outbox WHERE payload->>'action' = 'apikey.created' "
                      "AND payload->'metadata'->>'name' LIKE 'giga-gdb-20261231T000242-aea183-%'", cmds[0])

    def test_refuses_an_unexpected_prefix(self):
        with patch.object(gbr, "cp_run", lambda *a, **k: self.fail("ran")):
            for bad in ("giga-gdb-x' OR '1'='1", "other-prefix", "giga-gdb-"):
                with self.assertRaises(gbr.Fail):
                    gbr._drop_outbox_rows(SimpleNamespace(), bad)


class WithCopy(unittest.TestCase):
    def test_before_and_life_reach_the_box(self):
        asked = []

        def cp_run(_ctx, cmd, timeout, stdin):
            asked.append((cmd, timeout, json.loads(stdin)))
            return 'SEEN {"answered": []}'

        ctx = SimpleNamespace(t=SimpleNamespace(meta={}, api="http://10.0.0.1:3000", key="k"))
        with patch.object(cp_copy, "cp_run", cp_run):
            seen = cp_copy.with_copy(ctx, "", gbr.DRIVE, before=gbr.RELAY, life=gbr.LIFE_S, prefix="p")
        cmd, timeout, a = asked[0]
        self.assertEqual(seen, {"answered": []})
        self.assertEqual((a["before"], a["life"], a["prefix"]), (gbr.RELAY, gbr.LIFE_S, "p"))
        self.assertEqual(timeout, gbr.LIFE_S + 30)
        self.assertIn("exec(A['before'], globals())", cp_copy.DRIVE)
        self.assertIn("shutil.rmtree(d, ignore_errors=True); raise", cp_copy.DRIVE)   # a failed `before` leaves no dir
        self.assertIn("str(int(A.get('life', 120)))", cp_copy.DRIVE)

    def test_default_life_unchanged(self):
        asked = []

        def cp_run(_ctx, cmd, timeout, stdin):
            asked.append(timeout)
            return "SEEN {}"

        ctx = SimpleNamespace(t=SimpleNamespace(meta={}, api="http://10.0.0.1:3000", key="k"))
        with patch.object(cp_copy, "cp_run", cp_run):
            cp_copy.with_copy(ctx, "", "")
        self.assertEqual(asked, [150])


if __name__ == "__main__":
    unittest.main()
