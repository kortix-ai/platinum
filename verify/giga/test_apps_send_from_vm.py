"""send_from_vm: what an app's VM sends is the batch and its own token, and the check never sees that token."""
import gzip
import os
import subprocess
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from checks_apps_observe import send_from_vm
from core import Fail, Skip

TOKEN = "pttr_avm_1_00ff0"


class Vm:
    """Runs what exec is given here, with what the platform would put into the VM."""

    def __init__(self, **env):
        self.env = {"PATH": os.environ["PATH"], **env}

    def call(self, method, path, body):
        assert max(map(len, body["cmd"])) <= 4096 and len(body["cmd"]) <= 64
        r = subprocess.run(body["cmd"], env=self.env, capture_output=True, text=True)
        return {"exit_code": r.returncode, "stdout": r.stdout, "stderr": r.stderr}


class Send(unittest.TestCase):
    def setUp(self):
        self.got, case = [], self

        class Address(BaseHTTPRequestHandler):
            def do_POST(self):
                token = self.headers["x-platinum-trace-token"]
                case.got.append((token, self.headers["content-encoding"], self.rfile.read(int(self.headers["content-length"]))))
                self.send_response(200 if token == TOKEN else 401)
                self.end_headers()
                self.wfile.write(f"you are {token}".encode())

            def log_message(self, *a):
                pass
        self.s = HTTPServer(("127.0.0.1", 0), Address)
        threading.Thread(target=self.s.serve_forever, daemon=True).start()
        self.addCleanup(self.s.server_close)
        self.addCleanup(self.s.shutdown)
        self.vm = Vm(OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=f"http://127.0.0.1:{self.s.server_port}/", OTEL_EXPORTER_OTLP_TRACES_HEADERS=f"x-platinum-trace-token={TOKEN}")

    def test_the_batch_arrives_as_it_is_and_the_token_is_not_told(self):
        batch = gzip.compress(os.urandom(40_000))
        code, answer, took = send_from_vm(self.vm, "a", "v", batch, "gzip")
        self.assertEqual(self.got, [(TOKEN, "gzip", batch)])
        self.assertEqual((code, answer), (200, "you are pttr_..."))
        self.assertGreater(took, 0)

    def test_a_wrong_token_is_another_one(self):
        self.assertEqual(send_from_vm(self.vm, "a", "v", b"{", wrong=True)[0], 401)
        self.assertEqual(self.got, [(TOKEN[:-1] + "1", None, b"{")])

    def test_no_address_skips_and_no_answer_fails_without_the_token(self):
        with self.assertRaises(Skip):
            send_from_vm(Vm(), "a", "v", b"{}")
        self.vm.env["OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"] = f"http://127.0.0.1:1/{TOKEN}"
        with self.assertRaisesRegex(Fail, "exit [1-9]") as e:
            send_from_vm(self.vm, "a", "v", b"{}")
        self.assertNotIn(TOKEN, str(e.exception))


if __name__ == "__main__":
    unittest.main()
