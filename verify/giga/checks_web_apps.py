"""The Apps pages the dashboard ships. Whether an organization sees them is apps.* (checks_apps.py)."""
from contextlib import nullcontext
from urllib.parse import urljoin

import checks_web_cm as web
from checks_web_balance_art import scripts
from core import Fail, Skip, check

# One sentence of each page, as a person reads it.
MARKERS = (
    "The URL stops answering until you start the app again.",
    "It writes the Dockerfile and deploys for you.",
    "No GitHub account connected",
    "Sleep when idle",
    '"Wake"',
    '"aria-label":"Access"',  # an app's settings; the word alone is in many places
    'label:"Access",hint:',  # and the form for a new app
    'label:"Extra port",hint:',  # an extra port in that form
    "The app stops answering on it.",
    "Nobody can open it. For workers, bots and databases.",
    '"ap-urls"',  # the address of an extra port beside the app's own: it has no words of its own
    "Folder in the volume",
    "From the Dockerfile",
    " vCPU (default)",
    "No watched file changed",
    "ap-three ap-four",  # the number of VMs, beside the size
    "Create deploy hook",
    "Release command",
    "Start command",
    "Health command",
    "A new time limit counts from the next deploy.",
    '"Use port "',
    "Whoever can open the app can open this address too.",
    "Search everything kept",
    "Show new lines as they come in",
    "Lines over time",
    "Show only the logs",
    "Nothing is kept that this release printed.",
    "No traces received.",
    "Its first step has not arrived. These are the steps so far.",
    "Slow requests",
    "No samples in this time.",
    "No alert has gone off.",
    "No recent data",
    "An open pull request gets one with its next push.",
    "There is no monthly maximum.",
    " healthy`",  # of the VMs of an app, how many
    "ap-why",  # what a failing health check saw
    "Automatic number of VMs",
    "The number of VMs stays as it is",
    "Leave it empty if the app answers no HTTP.",
    "Stored encrypted and used only to pull the image.",
    "The login is used from the next deploy.",
)


@check("web.apps_pages", "web", kind="correctness", cost="light")
def apps_pages(ctx):
    """The dashboard's scripts hold every Apps page."""
    origin = web.web_origin(ctx.t.api)
    with nullcontext(origin) if origin else web._local_origin(ctx.note) as base:
        url = f"{base}/dashboard"
        code, headers, body, _ = web._fetch(url)
        if web._behind_sso(code, headers):
            raise Skip("dashboard behind SSO")
        if code != 200:
            raise Fail(f"GET /dashboard returned {code}")
        found = set()
        for src in scripts(body):
            status, _, js, _ = web._fetch(urljoin(url, src))
            if status != 200:
                raise Fail(f"dashboard script returned {status}")
            found.update(m for m in MARKERS if m in js)
        ctx.metric("web_apps_pages", len(found))
        if len(found) != len(MARKERS):
            raise Fail(f"the dashboard lacks {[m for m in MARKERS if m not in found]}")
