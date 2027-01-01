"""The registered ops check checks only fixed-class series and never emits the scrape."""
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import os
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(__file__))
import checks_meta
from core import REGISTRY, Target, run_check


class ReliabilityMetricsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        owner = cls

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_POST(self):
                if owner.increment:
                    owner.scrape = owner.scrape.replace('} 1\n', '} 2\n')
                self.send_response(404)
                self.end_headers()
                self.wfile.write(b'{}')

            def do_GET(self):
                if self.headers.get('Authorization') != 'Bearer synthetic-admin':
                    code, body = 401, '# /metrics requires the admin token\n'
                elif self.path.startswith('/v1/sandboxes'):
                    code, body = 200, '[]'
                else:
                    code, body = 200, owner.scrape
                self.send_response(code)
                self.end_headers()
                self.wfile.write(body.encode())

        cls.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.key = tempfile.NamedTemporaryFile(mode='w', delete=False)
        cls.key.write('synthetic-admin')
        cls.key.close()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join()
        os.unlink(cls.key.name)

    def setUp(self):
        type(self).increment = False
        type(self).scrape = ('platinum_reliability_metrics_enabled 1\n'
                            'platinum_request_db_server_execution_available 0\n'
                            'unrelated_sensitive_fleet_identity 1\n')
        for phase in ('driver_wait', 'assigned_round_trip'):
            type(self).scrape += ('platinum_request_db_phase_seconds_count{pool="request",'
                                 f'phase="{phase}",outcome="ok"}} 1\n')

    def probe(self, enabled=True):
        target = Target('local', f'http://127.0.0.1:{self.server.server_port}', 'synthetic-org',
                        meta={'admin_key_file': self.key.name, 'reliability_metrics_enabled': enabled})
        return run_check(REGISTRY['meta.reliability_metrics'], target, 'fixture')

    def test_registered_runner_checks_enabled_phases_without_exporting_other_sections(self):
        result = self.probe()
        self.assertEqual(result['status'], 'pass', result)
        self.assertEqual(result['metrics'], {'enabled': 1, 'phase_series': 2})
        for private in ('synthetic-admin', 'unrelated_sensitive_fleet_identity'):
            self.assertNotIn(private, json.dumps(result))

    def test_no_samples_is_not_zero_wait_and_unbounded_labels_fail(self):
        type(self).scrape = self.scrape.replace('phase="driver_wait"', 'phase="customer-path"')
        self.assertEqual(self.probe()['status'], 'fail')

    def test_disabled_hides_old_samples(self):
        type(self).scrape = 'platinum_reliability_metrics_enabled 0\nplatinum_request_db_server_execution_available 0\n'
        self.assertEqual(self.probe(False)['status'], 'pass')
        type(self).scrape += 'platinum_request_db_phase_seconds_count{pool="request",phase="driver_wait",outcome="ok"} 1\n'
        self.assertEqual(self.probe(False)['status'], 'fail')


if __name__ == '__main__':
    unittest.main()


class OperationMetricsTest(ReliabilityMetricsTest):
    def test_registered_operation_check_requires_actual_fixed_stages(self):
        type(self).scrape += 'platinum_operation_stage_available{operation="expose",stage="api_queue"} 0\n'
        for stage, outcome in [('api_total', 'error'), ('db_driver_wait', 'ok'), ('db_assigned_round_trip', 'ok')]:
            type(self).scrape += f'platinum_operation_stage_seconds_count{{operation="expose",stage="{stage}",outcome="{outcome}"}} 1\n'
        target = Target('local', f'http://127.0.0.1:{self.server.server_port}', 'synthetic-org',
                        meta={'admin_key_file': self.key.name, 'reliability_metrics_enabled': True})
        type(self).increment = True
        result = run_check(REGISTRY['meta.reliability_operation_stages'], target, 'fixture')
        self.assertEqual(result['status'], 'pass', result)
        self.assertEqual(result['metrics']['operation_series'], 3)
        type(self).increment = False
        self.assertEqual(run_check(REGISTRY['meta.reliability_operation_stages'], target, 'fixture')['status'], 'fail')
        type(self).scrape = self.scrape.replace('stage="api_total"', 'stage="private-path"')
        self.assertEqual(run_check(REGISTRY['meta.reliability_operation_stages'], target, 'fixture')['status'], 'fail')

    def test_production_alias_is_rejected_without_http(self):
        target = Target('local', 'https://api.platinum.dev', 'synthetic-org', meta={'reliability_metrics_enabled': True, 'admin_key_file': self.key.name})
        with patch.object(checks_meta, '_http', side_effect=AssertionError('must not send')) as http:
            self.assertEqual(run_check(REGISTRY['meta.reliability_operation_stages'], target, 'fixture')['status'], 'skip')
            http.assert_not_called()
