#!/usr/bin/env python3
"""Independent backstop that deletes disposable CI guests a lost controller left.

Runs against one lane's API (PT_API_URL): Development, or Production where the
Platinum CI org runs guests on the EU fleet. CI_MAX_AGE_MINUTES (default 360)
must stay above the controller's longest run deadline, or it would delete a
guest a live run still uses."""
import datetime as dt
import json
import os
import re
import urllib.error
import urllib.request

LANES = ("https://api-dev.platinum.dev", "https://api.platinum.dev")
API = os.environ.get("PT_API_URL", LANES[0]).rstrip("/")
MAX_AGE = dt.timedelta(minutes=int(os.environ.get("CI_MAX_AGE_MINUTES", "360")))
# controller.ts: a non-PR run's deadline is 240 minutes, plus guest setup.
MIN_AGE = dt.timedelta(minutes=250)


def expired(row, org, repo, now, api=API, max_age=MAX_AGE):
    metadata = row.get("metadata") or {}
    if (row.get("orgId") != org or row.get("deletedAt")
            or metadata.get("ci") != "platinum-ci" or metadata.get("repo") != repo
            or not re.fullmatch(r"ci-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", row.get("name") or "")
            or not re.fullmatch(r"sbx_[A-Z0-9]+", row.get("id") or "")
            or row.get("api_url", api) != api):
        return False
    try:
        created = dt.datetime.fromisoformat(row["createdAt"].replace("Z", "+00:00"))
        return now - created >= max_age
    except (KeyError, TypeError, ValueError):
        return False


class Client:
    def __init__(self, token, api=API):
        self.token = token
        self.api = api

    def request(self, method, path):
        request = urllib.request.Request(self.api + path, method=method, headers={
            "Authorization": "Bearer " + self.token,
            "Accept": "application/json",
            "User-Agent": "platinum-ci-expire/1",
        })
        # Refuse redirects rather than forwarding the QA credential elsewhere.
        class NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, *args, **kwargs):
                return None
        with urllib.request.build_opener(NoRedirect).open(request, timeout=30) as response:
            body = response.read()
            return json.loads(body) if body else None


def sweep(client, org, repo, now=None, api=API, max_age=MAX_AGE):
    now = now or dt.datetime.now(dt.timezone.utc)
    if client.request("GET", "/v1/auth/me").get("orgId") != org:
        raise RuntimeError("CI cleanup credential belongs to the wrong organization")
    # Collect before deleting: deleting while offset-paginating skips rows.
    candidates, offset = [], 0
    while True:
        page = client.request("GET", f"/v1/sandboxes?paginated=true&limit=200&offset={offset}")
        rows = page["rows"]
        candidates.extend(row["id"] for row in rows if expired(row, org, repo, now, api, max_age))
        if not page["has_more"]:
            break
        if not rows:
            raise RuntimeError("Empty CI cleanup page claims more rows")
        offset += len(rows)
    deleted = []
    for sid in candidates[:20]:
        try:
            row = client.request("GET", "/v1/sandboxes/" + sid)
            if expired(row, org, repo, now, api, max_age):
                client.request("DELETE", "/v1/sandboxes/" + sid)
                deleted.append(sid)
        except urllib.error.HTTPError as error:
            if error.code != 404:
                raise
    return {"expired": len(candidates), "delete_admitted": deleted}


if __name__ == "__main__":
    if API not in LANES:
        raise RuntimeError("CI expiration only runs against Development or Production")
    if MAX_AGE < MIN_AGE:
        raise RuntimeError(f"CI_MAX_AGE_MINUTES below {MIN_AGE} would delete guests of live runs")
    print(json.dumps(sweep(Client(os.environ["PT_TOKEN"]),
                           os.environ["CI_QA_ORG"], os.environ["GH_REPO"])))
