#!/usr/bin/env python3
"""Read-only, root-owned S3 scope proof for the guarded Development verifier.

The JSON config is deliberately a 0600 local file.  It is never sourced, its
values are never printed, and credentials stay in this process environment
rather than a command line.  The credential must have the intended Scaleway
Object Storage project as its preferred project and a bucket policy that permits
only the JuiceFS filesystem-name prefix while denying the supplied CAS and
object-FUSE sibling prefixes.
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import hmac
import json
import os
import re
import stat
import sys
import urllib.error
import urllib.parse
import urllib.request


REQUIRED = {
    "project_id",
    "bucket",
    "filesystem_name",
    "s3_endpoint",
    "s3_region",
    "s3_access_key",
    "s3_secret_key",
    "cas_bucket",
    "object_fuse_bucket",
}


class AuditError(Exception):
    pass


def fail(stage: str) -> "None":
    # Never include request URLs, bucket names, object prefixes, provider
    # replies, credentials, or system paths in a user-visible failure.
    raise AuditError(f"storage scope audit failed: {stage}")


def require_config(path: str) -> dict[str, str]:
    try:
        # Bind validation and parsing to one O_NOFOLLOW descriptor.  An lstat
        # followed by a separate open would let a writable parent swap the
        # checked root/user-owned 0600 file for a different credential.
        flags = os.O_RDONLY | getattr(os, "O_CLOEXEC", 0) | getattr(os, "O_NOFOLLOW", 0)
        fd = os.open(path, flags)
    except OSError:
        fail("0600 audit file is unavailable")
    try:
        with os.fdopen(fd, "r", encoding="utf-8") as f:
            st = os.fstat(f.fileno())
            # The verifier can run as a secured local operator (0600 caller
            # owned) or through a root-only automation file.  Either is safe
            # because the exact descriptor, not the pathname, is parsed.
            if not stat.S_ISREG(st.st_mode) or stat.S_IMODE(st.st_mode) != 0o600 or st.st_uid not in (0, os.geteuid()):
                fail("audit file is not an approved regular 0600 file")
            raw = json.load(f)
    except (OSError, ValueError, TypeError):
        fail("0600 audit file is invalid")
    if not isinstance(raw, dict) or set(raw) != REQUIRED:
        fail("root-only audit file has an unsafe schema")
    config: dict[str, str] = {}
    for key in REQUIRED:
        value = raw.get(key)
        if not isinstance(value, str) or not value or any(c in value for c in "\r\n\x00"):
            fail("0600 audit file has an unsafe value")
        config[key] = value
    return config


def sign(key: bytes, data: str) -> bytes:
    return hmac.new(key, data.encode("utf-8"), hashlib.sha256).digest()


def canonical_endpoint(value: str) -> str:
    endpoint = urllib.parse.urlsplit(value)
    if endpoint.scheme != "https" or not endpoint.netloc or endpoint.path not in ("", "/") or endpoint.query or endpoint.fragment or endpoint.username or endpoint.password:
        fail("audit endpoint is unsafe")
    host = endpoint.hostname
    if not host:
        fail("audit endpoint is unsafe")
    port = endpoint.port
    return f"{endpoint.scheme.lower()}://{host.lower()}{'' if port in (None, 443) else ':' + str(port)}"


def storage_identity_hash(config: dict[str, str]) -> str:
    fields = [
        "juicefs-storage-identity-v=1", config["project_id"].lower(),
        canonical_endpoint(config["s3_endpoint"]), config["bucket"], config["filesystem_name"],
    ]
    framed = "|".join(f"{len(field.encode('utf-8'))}:{field}" for field in fields)
    return hashlib.sha256(framed.encode("utf-8")).hexdigest()


def signed_get(config: dict[str, str], query: dict[str, str], *, bucket_name: str | None = None) -> tuple[int, bytes]:
    endpoint = urllib.parse.urlsplit(config["s3_endpoint"])
    canonical_endpoint(config["s3_endpoint"])
    now = dt.datetime.now(dt.timezone.utc)
    amz_date = now.strftime("%Y%m%dT%H%M%SZ")
    day = now.strftime("%Y%m%d")
    canonical_query = urllib.parse.urlencode(sorted(query.items()), quote_via=urllib.parse.quote, safe="~")
    canonical_path = "/" + urllib.parse.quote(bucket_name, safe="-_.~") if bucket_name else "/"
    payload_hash = hashlib.sha256(b"").hexdigest()
    canonical_headers = f"host:{endpoint.netloc}\nx-amz-content-sha256:{payload_hash}\nx-amz-date:{amz_date}\n"
    signed_headers = "host;x-amz-content-sha256;x-amz-date"
    canonical_request = f"GET\n{canonical_path}\n{canonical_query}\n{canonical_headers}\n{signed_headers}\n{payload_hash}"
    scope = f"{day}/{config['s3_region']}/s3/aws4_request"
    string_to_sign = "AWS4-HMAC-SHA256\n" + amz_date + "\n" + scope + "\n" + hashlib.sha256(canonical_request.encode("utf-8")).hexdigest()
    signing_key = sign(sign(sign(sign(("AWS4" + config["s3_secret_key"]).encode("utf-8"), day), config["s3_region"]), "s3"), "aws4_request")
    signature = hmac.new(signing_key, string_to_sign.encode("utf-8"), hashlib.sha256).hexdigest()
    authorization = f"AWS4-HMAC-SHA256 Credential={config['s3_access_key']}/{scope}, SignedHeaders={signed_headers}, Signature={signature}"
    request_url = urllib.parse.urlunsplit((endpoint.scheme, endpoint.netloc, canonical_path, canonical_query, ""))
    req = urllib.request.Request(request_url, method="GET", headers={
        "Host": endpoint.netloc,
        "X-Amz-Date": amz_date,
        "X-Amz-Content-Sha256": payload_hash,
        "Authorization": authorization,
    })
    try:
        with urllib.request.urlopen(req, timeout=20) as response:
            return response.status, response.read(1024 * 1024)
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read(1024 * 1024)
    except (urllib.error.URLError, OSError, ValueError):
        fail("S3 request was unavailable")


def assert_scope(config: dict[str, str], expected_project: str, expected_bucket: str, expected_prefix: str) -> None:
    # Scaleway Object Storage's S3 interface uses the IAM API key's preferred
    # project.  GetService therefore proves this credential is operating in the
    # configured project scope; standard S3 itself does not accept a project ID.
    if config["project_id"] != expected_project or config["bucket"] != expected_bucket or config["filesystem_name"] != expected_prefix:
        fail("root-only audit identity does not bind the requested project/bucket/filesystem")
    if len({config["bucket"], config["cas_bucket"], config["object_fuse_bucket"]}) != 3:
        fail("audit buckets are not dedicated")
    status, body = signed_get(config, {})
    names = re.findall(br"<Name>([^<]+)</Name>", body) if status == 200 else []
    if status != 200 or names != [config["bucket"].encode("utf-8")]:
        fail("preferred-project bucket listing was not the sole dedicated bucket")
    status, _ = signed_get(config, {"list-type": "2", "prefix": config["filesystem_name"] + "/"}, bucket_name=config["bucket"])
    if status != 200:
        fail("positive JuiceFS physical-prefix access was not proven")
    for sibling_bucket in (config["cas_bucket"], config["object_fuse_bucket"]):
        status, _ = signed_get(config, {"list-type": "2", "prefix": ""}, bucket_name=sibling_bucket)
        if status != 403:
            fail("sibling namespace access was not denied")


def main() -> int:
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--config", required=True)
    parser.add_argument("--project", required=True)
    parser.add_argument("--bucket", required=True)
    parser.add_argument("--prefix", required=True)
    parser.add_argument("--identity-hash", action="store_true")
    args = parser.parse_args()
    try:
        config = require_config(args.config)
        if args.identity_hash:
            print(storage_identity_hash(config))
            return 0
        assert_scope(config, args.project, args.bucket, args.prefix)
    except AuditError as exc:
        print(str(exc), file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
