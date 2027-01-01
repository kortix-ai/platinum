#!/usr/bin/env python3
"""Does a push to GitHub go live on an app, exactly once? Against a real GitHub App and a real deployment.

It only reads. The person who runs it makes the push. Before it: install the App from the dashboard
(Apps, GitHub accounts, Connect GitHub), and create an app from a repository of that connection.

    export PT_API_KEY=...                                  # apps:read is enough
    python3 verify/apps_github_live.py --api https://api-dev.platinum.dev --app app_... setup
    git push                                               # to the app's branch; then, at once:
    python3 verify/apps_github_live.py --api ... --app app_... push --sha "$(git rev-parse HEAD)" [--shows TEXT]

Then redeliver that push from the App's settings on GitHub (Advanced, Recent Deliveries) and run the `push` line again:
it still finds one deployment. `--shows` is text only the new revision serves, for proof from the URL itself.

What GitHub shows on that commit, also while it is deployed or after a deploy that fails (GITHUB_TOKEN: for a private repository):

    python3 verify/apps_github_live.py --api ... --app app_... status --sha "$(git rev-parse HEAD)"
"""
import argparse
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

PENDING = ("queued", "building", "booting", "checking")
# What the commit of a deployment can show. One that was superseded has served, or not.
SHOWS = {**dict.fromkeys(PENDING, ("pending",)), "live": ("success",), "superseded": ("success", "error"), "failed": ("failure", "error"), "cancelled": ("error",)}


def die(why):
    sys.exit(f"FAIL {why}")


def ok(what):
    print(f"ok   {what}", flush=True)


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--api", required=True)
    p.add_argument("--app", required=True)
    sub = p.add_subparsers(dest="step", required=True)
    sub.add_parser("setup", help="the install, the repository and the webhook, before any push")
    push = sub.add_parser("push", help="the deploy a push made")
    push.add_argument("--sha", required=True)
    push.add_argument("--shows", help="text only this revision serves")
    push.add_argument("--arrive-s", type=int, default=60, help="how long GitHub has to deliver the push")
    push.add_argument("--live-s", type=int, default=900, help="how long the deploy has to end")
    push.add_argument("--quiet-s", type=int, default=30, help="how long to look for a second deployment")
    status = sub.add_parser("status", help="what GitHub shows on a commit that was deployed")
    status.add_argument("--sha", required=True)
    status.add_argument("--wait-s", type=int, default=120, help="how long it may take to show it")
    a = p.parse_args()
    key = os.environ.get("PT_API_KEY") or die("set PT_API_KEY")

    def get(path, base=a.api.rstrip("/"), key=key):
        req = urllib.request.Request(base + path, headers={"user-agent": "platinum-verify", **({"authorization": f"Bearer {key}"} if key else {})})
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            die(f"GET {path} -> {e.code}")

    app = get(f"/v1/apps/{a.app}")
    source = app["source"]
    if source.get("kind") != "git" or not source.get("connection_id"):
        die("the app is not built from a connected repository")
    name = re.sub(r"^https://github\.com/|(\.git)?/*$", "", source["repo"])

    if a.step == "setup":
        listed = get("/v1/apps/connections")
        if not listed["github_app"]["configured"]:
            die("Connect GitHub is off here: github.app_id, app_slug, app_private_key, app_client_id and app_client_secret must all be set")
        ok("the platform has a whole GitHub App")
        conn = next((c for c in listed["connections"] if c["id"] == source["connection_id"]), None)
        if not conn or conn["kind"] != "github_app_installation":
            die("the app's connection is gone, or is a token and not an install")
        ok(f"installed on {conn['account_login']} (installation {conn['installation_id']})")
        found = get(f"/v1/apps/connections/{conn['id']}/repos?" + urllib.parse.urlencode({"q": name}))["repos"]
        if not any(r["full_name"].lower() == name.lower() for r in found):
            die(f"the installation was not given {name}")
        ok(f"it can read {name}")
        if not app["auto_deploy"]:
            die(f"deploy on push is off (paused by: {app.get('auto_deploy_paused_by')})")
        if not (app.get("git_webhook") or {}).get("via_github_app"):
            die("the App is not set up to send this repository's pushes here: github.webhook_secret, the App's push event, its webhook URL (this API's own address and /v1/apps/github/webhook) and content type JSON (an answer is kept for 60 s)")
        ok("the App is set up to send its pushes here; whether its webhook is active, and has our secret, only a push shows")
        return

    if not re.fullmatch(r"[0-9a-f]{40}", a.sha):
        die("--sha takes the whole commit id")

    if a.step == "status":
        context, until = f"platinum/{app['slug']}", time.monotonic() + a.wait_s
        while True:
            # A rollback says nothing: the commit it goes back to has said how its deploy went.
            mine = [d for d in get(f"/v1/apps/{a.app}/deployments") if (d.get("commit") or {}).get("sha") == a.sha and d["trigger"] != "rollback" and d["started_at"]]
            newest = max(mine, key=lambda d: d["seq"], default=None) or die(f"no deployment of {a.sha[:7]} has begun")
            shown = next((s for s in get(f"/repos/{name}/commits/{a.sha}/status?per_page=100", "https://api.github.com", os.environ.get("GITHUB_TOKEN"))["statuses"] if s["context"] == context), None)
            if shown and shown["state"] in SHOWS[newest["status"]]:
                return ok(f"deployment #{newest['seq']} is {newest['status']}, and GitHub shows {context}: {shown['state']}, {shown['description']!r}, {shown['target_url']}")
            if time.monotonic() > until:
                die(f"deployment #{newest['seq']} is {newest['status']}, and after {a.wait_s} s GitHub shows {(shown or {}).get('state', 'nothing')} for {context}: may the App write commit statuses there?")
            time.sleep(5)

    def of_push():
        return [d for d in get(f"/v1/apps/{a.app}/deployments") if (d.get("commit") or {}).get("sha") == a.sha and d["trigger"] == "push"]

    began = time.monotonic()
    while not (mine := of_push()):
        if time.monotonic() - began > a.arrive_s:
            die(f"no deployment of {a.sha[:7]} by a push after {a.arrive_s} s")
        time.sleep(2)
    d = mine[0]
    ok(f"the push made deployment #{d['seq']}")
    while d["status"] in PENDING:
        if time.monotonic() - began > a.live_s:
            die(f"deployment #{d['seq']} is still {d['status']} after {a.live_s} s")
        time.sleep(3)
        d = next(x for x in of_push() if x["id"] == d["id"])
    app = get(f"/v1/apps/{a.app}")
    if d["status"] != "live" or app["currentDeploymentId"] != d["id"]:
        die(f"deployment #{d['seq']} ended {d['status']}: {d.get('errorMessage')}")
    ok(f"{a.sha[:7]} is live at {app['url']}")
    if a.shows:
        # The key is for the API alone: the app is somebody's code.
        with urllib.request.urlopen(urllib.request.Request(app["url"], headers={"user-agent": "platinum-verify", "cache-control": "no-cache"}), timeout=30) as r:
            if a.shows not in r.read(5_000_000).decode("utf-8", "replace"):
                die("the app's URL does not serve that text")
        ok("its URL serves that revision")
    time.sleep(a.quiet_s)
    if len(mine := of_push()) != 1:
        die(f"{len(mine)} deployments of one push: " + ", ".join(f"#{x['seq']} {x['status']}" for x in mine))
    ok("one push, one deployment")


if __name__ == "__main__":
    main()
