"""Read the volume creation guidance shipped by the dashboard."""
from contextlib import nullcontext
from urllib.parse import urljoin

import checks_web_cm as web
from checks_web_balance_art import scripts
from core import Fail, Skip, check


@check("web.volume_labels", "web", kind="correctness", cost="light")
def volume_labels(ctx):
    """The dashboard explains live Drives and per-mount Disks in the creation dialog."""
    origin = web.web_origin(ctx.t.api)
    with nullcontext(origin) if origin else web._local_origin(ctx.note) as base:
        url = f"{base}/dashboard"
        code, headers, body, _ = web._fetch(url)
        if web._behind_sso(code, headers):
            raise Skip("dashboard behind SSO")
        if code != 200:
            raise Fail(f"GET /dashboard returned {code}")
        markers = ("A Drive shares one live filesystem", "a Disk with a synced copy per mount")
        found = set()
        for src in scripts(body):
            status, _, js, _ = web._fetch(urljoin(url, src))
            if status != 200:
                raise Fail(f"dashboard script returned {status}")
            found.update(m for m in markers if m in js)
            if len(found) == len(markers):
                break
        ctx.metric("web_volume_labels", len(found))
        if len(found) != len(markers):
            raise Fail("dashboard scripts lack the Drive and Disk creation guidance")
