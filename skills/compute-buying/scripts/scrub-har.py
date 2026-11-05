#!/usr/bin/env python3
"""Scrub a HAR before anyone else sees it.

    python3 -I scrub-har.py <in.har> <out.har>

Removes: cookies (request and response), Cookie / Set-Cookie / Authorization /
Proxy-Authorization / X-Auth-Token / X-Ovh-* / CSRF headers, every POST body
(a login form carries the password), query values of keys that look like
tokens, and response bodies of non-public hosts (robot.hetzner.com,
accounts.hetzner.com, ovh manager, scaleway console). Prints what it removed.
Exit 1 if a known secret marker survives.
"""
import json
import re
import sys
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

SECRET_HEADERS = re.compile(r"^(cookie|set-cookie|authorization|proxy-authorization|x-auth-token|x-ovh-.*|x-csrf.*|x-xsrf.*)$", re.I)
SECRET_QUERY = re.compile(r"(token|session|sid|auth|key|secret|code|password|_id$|^id$|uid)", re.I)
PRIVATE_HOSTS = re.compile(r"(robot\.hetzner\.com|accounts\.hetzner\.com|console\.hetzner|ovh\.com/manager|manager\.(eu|us)\.ovhcloud|console\.scaleway)", re.I)
MARKERS = re.compile(r"(htok_[A-Za-z0-9]+|pt_live_[A-Za-z0-9]+|PHPSESSID=|robot=|password=)", re.I)


def scrub_url(u: str) -> str:
    p = urlsplit(u)
    q = [(k, "REDACTED" if SECRET_QUERY.search(k) else v) for k, v in parse_qsl(p.query, keep_blank_values=True)]
    return urlunsplit((p.scheme, p.netloc, p.path, urlencode(q), ""))


def main(src: str, dst: str) -> int:
    har = json.load(open(src))
    n = {"headers": 0, "cookies": 0, "post_bodies": 0, "private_bodies": 0}
    for e in har["log"]["entries"]:
        for part in (e["request"], e["response"]):
            before = len(part.get("headers", []))
            part["headers"] = [h for h in part.get("headers", []) if not SECRET_HEADERS.match(h["name"])]
            n["headers"] += before - len(part["headers"])
            n["cookies"] += len(part.get("cookies", []))
            part["cookies"] = []
        req = e["request"]
        req["url"] = scrub_url(req["url"])
        req["queryString"] = [{"name": q["name"], "value": "REDACTED" if SECRET_QUERY.search(q["name"]) else q["value"]} for q in req.get("queryString", [])]
        if req.get("postData"):
            req["postData"] = {"mimeType": req["postData"].get("mimeType", ""), "text": "REDACTED"}
            n["post_bodies"] += 1
        content = e["response"].get("content") or {}
        if PRIVATE_HOSTS.search(req["url"]) and content.get("text"):
            content["text"] = "REDACTED"
            n["private_bodies"] += 1
        if "redirectURL" in e["response"]:
            e["response"]["redirectURL"] = scrub_url(e["response"]["redirectURL"]) if e["response"]["redirectURL"] else ""
    out = json.dumps(har)
    left = MARKERS.findall(out)
    json.dump(har, open(dst, "w"))
    print(json.dumps({"entries": len(har["log"]["entries"]), "removed": n, "secret_markers_left": len(left)}))
    return 1 if left else 0


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    sys.exit(main(sys.argv[1], sys.argv[2]))
