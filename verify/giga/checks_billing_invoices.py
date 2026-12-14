"""Invoice documents: a PDF link resolves to the current document, for the org's own invoices only."""
from __future__ import annotations

import time
import urllib.error
import urllib.request

from core import Fail, check


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Hand the 302 back instead of following it: following would carry the lane key's
    Authorization header to the payment provider's host."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: D401, ARG002
        return None


def _get_no_redirect(ctx, path):
    req = urllib.request.Request(ctx.t.api + path, method="GET", headers={
        "Authorization": f"Bearer {ctx.t.key}", "User-Agent": "giga-eval/1"})
    opener = urllib.request.build_opener(_NoRedirect)
    t0 = time.perf_counter()
    try:
        with opener.open(req, timeout=60) as resp:
            return resp.status, dict(resp.headers), (time.perf_counter() - t0) * 1000.0
    except urllib.error.HTTPError as e:
        with e:
            return e.code, dict(e.headers), (time.perf_counter() - t0) * 1000.0


def _fetch_document(url):
    """The first bytes of the document a redirect points at, fetched WITHOUT any credential."""
    with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "giga-eval/1"}), timeout=60) as r:
        return r.read(5)


@check("billing.invoice_pdf_current", "billing", needs=("user_token",))
def invoice_pdf_current(ctx):
    """GET /v1/billing/invoices/:id/pdf. An id the org does not own is the route's own 404, never a
    route miss and never a 5xx. Each of the org's invoices with a document redirects to a link that
    serves a PDF NOW: the stored Stripe link expires (prod 2026-12-14: 15 of 28 stored links served
    a 21-byte HTML page instead of the PDF; a fresh retrieve fixed all 15)."""
    code, b, _ = ctx.req("GET", "/v1/billing/invoices/in_gigaNoSuchInvoice000/pdf", retry_503=False)
    if code != 404 or not isinstance(b, dict) or b.get("error") == "no such route":
        raise Fail(f"unknown invoice id -> HTTP {code} {str(b)[:160]} (want the route's own 404)")
    code, b, _ = ctx.req("GET", "/v1/billing/invoices/x'%20or%201=1/pdf", retry_503=False)
    if code != 404:
        raise Fail(f"malformed invoice id -> HTTP {code} {str(b)[:160]}")

    code, b, _ = ctx.req("GET", "/v1/billing/invoices?limit=5")
    if code != 200 or not isinstance(b, dict) or not isinstance(b.get("invoices"), list):
        raise Fail(f"GET /v1/billing/invoices -> HTTP {code} {str(b)[:160]}")
    docs = [i for i in b["invoices"] if i.get("pdf_url") or i.get("hosted_url")]
    ctx.metric("invoices_with_document", len(docs))
    if not docs:
        ctx.note("the target org has no invoice with a document; only the 404 contract was exercised")
        return
    for inv in docs[:2]:
        code, headers, ms = _get_no_redirect(ctx, f"/v1/billing/invoices/{inv['id']}/pdf")
        ctx.time("invoice_pdf_redirect", ms)
        loc = headers.get("Location") or headers.get("location") or ""
        if code != 302 or not loc.startswith("https://"):
            raise Fail(f"invoice {inv['id']} pdf -> HTTP {code} location={loc[:80]!r} (want 302 to https)")
        try:
            head = _fetch_document(loc)
        except urllib.error.HTTPError as e:
            raise Fail(f"invoice {inv['id']} document link -> HTTP {e.code}") from None
        if not (head.startswith(b"%PDF") or inv.get("pdf_url") is None):
            raise Fail(f"invoice {inv['id']} document link served {head!r}, not a PDF")
