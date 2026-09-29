#!/usr/bin/env python3
"""Independent six-hour backstop for disposable Development CI guests."""
import datetime as dt
import json
import os
import re
import urllib.error
import urllib.request

API = "https://api-dev.platinum.dev"
MAX_AGE = dt.timedelta(hours=6)


def expired(row, org, repo, now):
    metadata = row.get("metadata") or {}
    if (row.get("orgId") != org or row.get("deletedAt")
            or metadata.get("ci") != "platinum-ci" or metadata.get("repo") != repo
            or not re.fullmatch(r"ci-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", row.get("name") or "")
            or not re.fullmatch(r"sbx_[A-Z0-9]+", row.get("id") or "")
            or row.get("api_url", API) != API):
        return False
    try:
        created = dt.datetime.fromisoformat(row["createdAt"].replace("Z", "+00:00"))
        return now - created >= MAX_AGE
    except (KeyError, TypeError, ValueError):
        return False


class Client:
    def __init__(self, token):
        self.token = token

    def request(self, method, path):
        request = urllib.request.Request(API + path, method=method, headers={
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


def sweep(client, org, repo, now=None):
    now = now or dt.datetime.now(dt.timezone.utc)
    if client.request("GET", "/v1/auth/me").get("orgId") != org:
        raise RuntimeError("CI cleanup credential belongs to the wrong organization")
    # Collect before deleting: deleting while offset-paginating skips rows.
    candidates, offset = [], 0
    while True:
        page = client.request("GET", f"/v1/sandboxes?paginated=true&limit=200&offset={offset}")
        rows = page["rows"]
        candidates.extend(row["id"] for row in rows if expired(row, org, repo, now))
        if not page["has_more"]:
            break
        if not rows:
            raise RuntimeError("Empty CI cleanup page claims more rows")
        offset += len(rows)
    deleted = []
    for sid in candidates[:20]:
        try:
            row = client.request("GET", "/v1/sandboxes/" + sid)
            if expired(row, org, repo, now):
                client.request("DELETE", "/v1/sandboxes/" + sid)
                deleted.append(sid)
        except urllib.error.HTTPError as error:
            if error.code != 404:
                raise
    return {"expired": len(candidates), "delete_admitted": deleted}


if __name__ == "__main__":
    if os.environ["PT_API_URL"].rstrip("/") != API:
        raise RuntimeError("CI expiration only runs against Development")
    print(json.dumps(sweep(Client(os.environ["PT_TOKEN"]),
                           os.environ["CI_QA_ORG"], os.environ["GH_REPO"])))
