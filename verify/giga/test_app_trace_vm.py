"""app_trace_vm.py: what the VM sends is the batch and its own key, that key is told to nobody else, and a release's own word wins."""
import contextlib
import gzip
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import app_trace_vm as v
from core import Fail, Skip

KEY, OTHER = "pttr_avm_1_00ff0", "pttr_avm_1_77777"


class Send(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.d)
        curl = Path(self.d, "curl")  # the VM's curl, which writes down its command line
        curl.write_text(f'#!/bin/sh\necho "$@" >> {self.d}/ran\nexec {shutil.which("curl")} "$@"\n')
        curl.chmod(0o755)
        self.got, case = [], self

        class Address(BaseHTTPRequestHandler):
            def do_POST(self):
                key = self.headers["x-platinum-trace-token"]
                case.got.append((key, self.headers["content-encoding"], self.rfile.read(int(self.headers["content-length"]))))
                self.send_response(200 if key in (KEY, OTHER) else 401)
                self.end_headers()
                self.wfile.write(f"you are {key}".encode())

            def log_message(self, *a):
                pass
        s = HTTPServer(("127.0.0.1", 0), Address)
        threading.Thread(target=s.serve_forever, daemon=True).start()
        self.addCleanup(s.server_close)
        self.addCleanup(s.shutdown)
        self.url = f"http://127.0.0.1:{s.server_port}/"

    def vm(self, **told):
        """An app's VM, in a directory here, which its release told this."""
        def call(method, path, body=None):
            if not path.endswith("/exec"):
                return {"id": "app_1", "deployment": {"id": "dep_1"}, "currentSandboxId": "sbx_1"}
            self.assertTrue(len(body["cmd"]) <= 64 and max(map(len, body["cmd"])) <= 4096 and "pttr_" not in str(body))
            r = subprocess.run([w.replace(v.TOLD, self.d + "/told") for w in body["cmd"]], env={"PATH": f"{self.d}:{os.environ['PATH']}", **told}, capture_output=True, text=True)
            return {"exit_code": r.returncode, "stdout": r.stdout, "stderr": r.stderr}
        self.notes = []
        ctx = SimpleNamespace(note=self.notes.append, t=SimpleNamespace(name="lane", api="http://api.invalid", meta={}))
        return v.TraceVm(ctx, SimpleNamespace(call=call, create=lambda source: call("POST", ""), live=lambda *a: None))

    @contextlib.contextmanager
    def control_plane(self, key=KEY):
        def put(ctx, method, path, data):
            Path(self.d, "told").write_bytes(data)
            return 200, b""
        with mock.patch.object(v, "db", return_value=[["avm_1"]]), mock.patch.object(v.g, "raw", side_effect=put), \
                mock.patch.object(v, "with_copy", return_value=self.told(key)) as asked:
            yield asked

    def told(self, key):
        return {"OTEL_EXPORTER_OTLP_TRACES_ENDPOINT": self.url, "OTEL_EXPORTER_OTLP_TRACES_HEADERS": f"x-platinum-trace-token={key}"}

    def test_a_vm_that_was_told_uses_that_and_asks_nobody(self):
        batch = gzip.compress(os.urandom(40_000))
        with self.control_plane() as asked:
            vm = self.vm(**self.told(OTHER))
            code, answer, took = vm.send(batch, "gzip")
        self.assertEqual(self.got, [(OTHER, "gzip", batch)])
        self.assertEqual((code, answer, vm.gave), (200, "you are pttr_...", False))
        self.assertGreater(took, 0)
        self.assertEqual(self.notes, [])
        asked.assert_not_called()

    def test_a_vm_that_was_told_nothing_is_given_its_key_once(self):
        with self.control_plane() as asked:
            vm = self.vm()
            codes = [vm.send(b"{", wrong=True)[0], vm.send(b"{")[0]]
        self.assertEqual((codes, vm.gave), ([401, 200], True))
        self.assertEqual([k for k, _, _ in self.got], [KEY[:-1] + "1", KEY])
        asked.assert_called_once()
        self.assertEqual(self.notes, [v.GAVE])
        self.assertEqual(asked.call_args.kwargs["vm"], "avm_1")

    def test_the_key_is_on_no_command_line_and_in_no_failure(self):
        with self.control_plane():
            vm = self.vm()
            vm.send(b"{")
            self.assertNotIn("pttr_", Path(self.d, "ran").read_text())
            Path(self.d, "told").write_text(f"http://127.0.0.1:1/{KEY}\nx-platinum-trace-token={KEY}\n")
            with self.assertRaisesRegex(Fail, "exit [1-9]") as e:
                vm.send(b"{")
        self.assertNotIn(KEY, str(e.exception))

    def test_production_is_never_asked(self):
        with self.control_plane() as asked:
            vm = self.vm()
            vm.ctx.t.name = "prod"
            with self.assertRaisesRegex(Skip, "nowhere to send traces yet.*production"):
                vm.send(b"{")
        asked.assert_not_called()


if __name__ == "__main__":
    unittest.main()
