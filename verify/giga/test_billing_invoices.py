"""billing.invoice_pdf_current against loopback control planes: one that serves the PDF route, one that
predates it (a route miss), one whose redirect lands on a stale HTML page. Real loopback HTTP, no network."""
import http.server
import json
import threading
import time
import unittest

import checks_billing_invoices  # noqa: F401 — registers the check under test
import core
from core import REGISTRY, Target


class _Doc(http.server.BaseHTTPRequestHandler):
    """The payment provider's document host. Refuses any request that carries a bearer token."""
    body = b"%PDF-1.7 fake"
    saw_auth = False

    def do_GET(self):
        if self.headers.get("Authorization"):
            _Doc.saw_auth = True
        self.send_response(200)
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Content-Length", str(len(_Doc.body)))
        self.end_headers()
        self.wfile.write(_Doc.body)

    def log_message(self, *a):
        pass


class _Api(http.server.BaseHTTPRequestHandler):
    mode = "route"          # "route" | "old"
    doc_url = ""
    statement = None        # the /v1/billing/usage-statement body to answer with

    def _json(self, code, out):
        body = json.dumps(out).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/v1/billing/usage-statement" and _Api.mode == "route":
            month = self.path.split("month=")[1] if "month=" in self.path else ""
            if month == time.strftime("%Y-%m", time.gmtime()):
                return self._json(200, {"month": month, **(_Api.statement or {})})
            return self._json(400, {"error": "month must be YYYY-MM", "code": "bad_request"})
        if path == "/v1/billing/invoices":
            return self._json(200, {"invoices": [{"id": "in_A1", "pdf_url": "https://stale.example/pdf", "hosted_url": None}]})
        if _Api.mode == "route" and path.startswith("/v1/billing/invoices/") and path.endswith("/pdf"):
            if path == "/v1/billing/invoices/in_A1/pdf":
                self.send_response(302)
                self.send_header("Location", _Api.doc_url)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return None
            return self._json(404, {"error": "invoice not found", "code": "not_found"})
        return self._json(404, {"error": "no such route", "code": "not_found"})

    def log_message(self, *a):
        pass


class _Servers(unittest.TestCase):
    """A loopback control plane and a loopback document host, both torn down after each test."""

    def setUp(self):
        self.api = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Api)
        self.doc = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Doc)
        for s in (self.api, self.doc):
            threading.Thread(target=s.serve_forever, daemon=True).start()
            self.addCleanup(s.server_close)
            self.addCleanup(s.shutdown)
        pause = core.request_pause
        core.request_pause = lambda ctx, s, **kw: None
        self.addCleanup(lambda: setattr(core, "request_pause", pause))
        # The check insists the document link is https; loopback serves http, so the passing test views
        # the redirect as https and fetches it over http (see https_view / fetch).
        _Api.doc_url = f"http://127.0.0.1:{self.doc.server_address[1]}/doc.pdf"
        _Doc.body = b"%PDF-1.7 fake"
        _Doc.saw_auth = False



class InvoicePdfCheckTests(_Servers):
    def run_check(self, mode):
        _Api.mode = mode
        t = Target(name="lane", api=f"http://127.0.0.1:{self.api.server_address[1]}", key="not-a-credential",
                   budget_sandboxes=0, meta={})
        return core.run_check(REGISTRY["billing.invoice_pdf_current"], t, "run")

    def test_a_control_plane_without_the_route_fails(self):
        r = self.run_check("old")
        self.assertEqual(r["status"], "fail")
        self.assertIn("want the route's own 404", r["detail"])

    def test_a_redirect_that_is_not_https_fails(self):
        r = self.run_check("route")
        self.assertEqual(r["status"], "fail")
        self.assertIn("want 302 to https", r["detail"])

    def test_the_route_passes_and_the_document_is_fetched_without_the_key(self):
        real = checks_billing_invoices._get_no_redirect

        def https_view(ctx, path):
            code, headers, ms = real(ctx, path)
            if headers.get("Location", "").startswith("http://127.0.0.1"):
                headers["Location"] = "https://" + headers["Location"][len("http://"):]
            return code, headers, ms

        opened = []
        real_fetch = checks_billing_invoices._fetch_document

        def fetch(url):
            opened.append(url)
            return real_fetch(url.replace("https://", "http://", 1))

        checks_billing_invoices._get_no_redirect = https_view
        checks_billing_invoices._fetch_document = fetch
        self.addCleanup(lambda: setattr(checks_billing_invoices, "_get_no_redirect", real))
        self.addCleanup(lambda: setattr(checks_billing_invoices, "_fetch_document", real_fetch))

        r = self.run_check("route")
        self.assertEqual(r["status"], "pass", r.get("detail"))
        self.assertEqual(len(opened), 1)
        self.assertFalse(_Doc.saw_auth, "the lane key reached the document host")

        _Doc.body = b"<html>expired</html>"
        r = self.run_check("route")
        self.assertEqual(r["status"], "fail")
        self.assertIn("not a PDF", r["detail"])


class UsageStatementCheckTests(_Servers):
    """billing.usage_statement_lines against the same loopback control planes."""

    GOOD = {"complete": False, "usage_usd": 2.5, "lines": [
        {"description": "Compute: 10 vCPU-hours", "amount_cents": 200, "amount_usd": 2.0},
        {"description": "Memory: 40 GiB-hours", "amount_cents": 50, "amount_usd": 0.5},
        {"description": "Charged to your Platinum credit balance", "amount_cents": -250, "amount_usd": -2.5}]}

    def run_stmt(self, mode, statement):
        _Api.mode = mode
        _Api.statement = statement
        t = Target(name="lane", api=f"http://127.0.0.1:{self.api.server_address[1]}", key="not-a-credential",
                   budget_sandboxes=0, meta={})
        return core.run_check(REGISTRY["billing.usage_statement_lines"], t, "run")

    def test_a_statement_that_totals_zero_passes(self):
        r = self.run_stmt("route", self.GOOD)
        self.assertEqual(r["status"], "pass", r.get("detail"))

    def test_an_empty_month_passes(self):
        r = self.run_stmt("route", {"complete": False, "usage_usd": 0, "lines": []})
        self.assertEqual(r["status"], "pass", r.get("detail"))

    def test_a_control_plane_without_the_route_fails(self):
        r = self.run_stmt("old", self.GOOD)
        self.assertEqual(r["status"], "fail")
        self.assertIn("HTTP 404", r["detail"])

    def test_a_statement_that_does_not_total_zero_fails(self):
        bad = {**self.GOOD, "lines": self.GOOD["lines"][:2] + [{"description": "Charged", "amount_cents": -200}]}
        r = self.run_stmt("route", bad)
        self.assertEqual(r["status"], "fail")
        self.assertIn("is not minus the 250 cents", r["detail"])


if __name__ == "__main__":
    unittest.main()
