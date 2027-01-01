"""pt billing invoices and invoice-pdf, against the API's own answer. Read-only."""
import json
import tempfile
from pathlib import Path

from checks_cli_billing import _pt
from checks_cli_volume_labels import _cli
from core import Fail, check


@check("billing.cli_invoices", "billing", kind="correctness", cost="light", needs=("user_token",))
def cli_invoices(ctx):
    """pt billing invoices lists what the API lists; invoice-pdf writes a PDF, and no file for an invoice the org does not have."""
    code, want, _ = ctx.req("GET", "/v1/billing/invoices?limit=5")
    if code != 200:
        raise Fail(f"GET /v1/billing/invoices -> HTTP {code}")
    with _cli() as cli, tempfile.TemporaryDirectory(prefix="giga-invoice-") as tmp:
        p = _pt(ctx, cli, "invoices", "--limit", "5", "-o", "json")
        if p.returncode or [i["id"] for i in json.loads(p.stdout)["invoices"]] != [i["id"] for i in want["invoices"]]:
            raise Fail(f"pt billing invoices exited {p.returncode} and is not the API's list: {p.stderr[:160]}")
        p = _pt(ctx, cli, "invoice-pdf", "in_gigaNoSuchInvoice000", cwd=tmp)
        if p.returncode != 1 or "invoice not found" not in p.stderr or list(Path(tmp).iterdir()):
            raise Fail(f"pt billing invoice-pdf of an unknown invoice exited {p.returncode}: {p.stderr[:160]}")
        docs = [i["id"] for i in want["invoices"] if i.get("pdf_url")][:1]
        for iid in docs:
            p = _pt(ctx, cli, "invoice-pdf", iid, cwd=tmp)
            if p.returncode or not (Path(tmp) / f"{iid}.pdf").read_bytes().startswith(b"%PDF-"):
                raise Fail(f"pt billing invoice-pdf {iid} exited {p.returncode}: {p.stderr[:160]}")
    ctx.metric("cli_invoice_list_matches_api", 1)
    ctx.metric("cli_invoice_pdfs_written", len(docs))
