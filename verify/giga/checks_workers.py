"""Worker deployment correctness through public REST and independently signed storage reads.

No cell is created: these checks prove the deployment/storage contract, not guest adoption.
"""
from __future__ import annotations

import datetime
import hashlib
import hmac
import json
import re
import secrets
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from contextlib import nullcontext

import gutil
from checks_deep_account import multipart, mutating, require_workers
from core import Fail, Skip, StateProbeIncomplete, check

NAME = re.compile(r"[a-z0-9][a-z0-9-]{0,62}\Z")


def owned_name(run_id):
    name = f"giga-wl-{hashlib.sha256(str(run_id).encode()).hexdigest()[:12]}-{secrets.token_hex(8)}"
    if not NAME.fullmatch(name):
        raise Fail("invalid owned Worker name")
    return name


def bundle(name, variant):
    return (f"// giga owned {name} variant {variant}\n"
            f"export default {{ fetch() {{ return new Response('{name}:{variant}'); }} }};\n").encode()


def manifest(name, variant):
    return {"script_name": name, "main_module": "index.js", "do_classes": [], "sqlite_classes": [],
            "raw_metadata": {"giga_owner": name, "variant": variant}}


def version_of(data):
    return hashlib.sha256(data).hexdigest()[:16]


def same_json(actual, expected):
    """JSON type-exact equality: Python's True == 1 must not certify a manifest."""
    try:
        return json.dumps(actual, sort_keys=True, allow_nan=False) == json.dumps(expected, sort_keys=True, allow_nan=False)
    except (TypeError, ValueError):
        return False


def signed_headers(method, url, credential):
    """SigV4 header authentication for the API-issued, Worker-scoped S3 credential."""
    u = urllib.parse.urlsplit(url)
    stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    date, region = stamp[:8], credential["region"]
    enc = lambda s: urllib.parse.quote(s, safe="-_.~")
    query = "&".join(sorted(f"{enc(k)}={enc(v)}" for k, v in urllib.parse.parse_qsl(u.query, keep_blank_values=True)))
    headers = {"host": u.netloc, "x-amz-content-sha256": "UNSIGNED-PAYLOAD", "x-amz-date": stamp}
    names = ";".join(sorted(headers))
    canonical = "\n".join((method, u.path or "/", query,
                            "".join(f"{k}:{headers[k]}\n" for k in sorted(headers)), names, "UNSIGNED-PAYLOAD"))
    scope = f"{date}/{region}/s3/aws4_request"
    text = f"AWS4-HMAC-SHA256\n{stamp}\n{scope}\n{hashlib.sha256(canonical.encode()).hexdigest()}"
    key = ("AWS4" + credential["secret_access_key"]).encode()
    for part in (date, region, "s3", "aws4_request"):
        key = hmac.new(key, part.encode(), hashlib.sha256).digest()
    signature = hmac.new(key, text.encode(), hashlib.sha256).hexdigest()
    headers["Authorization"] = (f"AWS4-HMAC-SHA256 Credential={credential['access_key_id']}/{scope}, "
                                f"SignedHeaders={names}, Signature={signature}")
    return headers


class WorkerLifecycle:
    REQUEST_S = 15
    CLEANUP_S = 30
    LIFECYCLE_S = 120

    def __init__(self, ctx):
        self.ctx, self.name = ctx, owned_name(ctx.run_id)
        self.path = f"/v1/workers/{self.name}"
        self.deadline = min(time.time() + self.LIFECYCLE_S, getattr(ctx, "deadline", None) or float("inf"))
        self.credential = None
        self.owned = False
        self.pending_upload = None
        self.pending_activation = None
        self.uploads = {}
        self.ctx.metric("worker_name", self.name)
        self.ctx.metric("worker_cleanup_verified", False)

    def guard(self):
        if getattr(self.ctx, "stop", None) is not None and self.ctx.stop.is_set():
            raise StateProbeIncomplete("Worker lifecycle cancelled before completion")
        if time.time() >= self.deadline:
            raise StateProbeIncomplete("Worker lifecycle deadline before completion")

    def request(self, method, path, *, cleanup=False, **kw):
        if not cleanup:
            self.guard()
        deadline = self.cleanup_deadline if cleanup else self.deadline
        remaining = deadline - time.time()
        if remaining <= 0:
            raise StateProbeIncomplete("Worker cleanup deadline" if cleanup else "Worker lifecycle deadline")
        with self.ctx.cleanup_phase(timeout=remaining) if cleanup else nullcontext():
            # Measured requests take no retries: a 429/503 there is part of the result. Cleanup only has to
            # finish: a DELETE the org write limiter refused (429) left the Worker up, and the absence checks
            # after it failed the run (lane 2026-11-15: "delete HTTP 429; … HTTP 200, expected 404", on PRs
            # that touched nothing near Workers). It retries within the cleanup deadline.
            return self.ctx.req(method, path, timeout=min(self.REQUEST_S, remaining),
                                retry_429=cleanup, retry_503=cleanup, **kw)

    def api(self, method, path, expected, *, cleanup=False, **kw):
        code, data, ms = self.request(method, path, cleanup=cleanup, **kw)
        # A received incorrect response remains a failure even if stop arrived in flight.
        if code != expected:
            raise Fail(f"Worker {method} {path}: HTTP {code}, expected {expected}")
        if not isinstance(data, dict):
            raise Fail(f"Worker {method} {path}: expected JSON object")
        self.ctx.time("worker_" + method.lower(), ms)
        return data

    def storage(self, key="", *, listing=False, cleanup=False):
        endpoint = self.credential["endpoint"].rstrip("/")
        url = endpoint + "/" + self.name + ("/" + key if key else "")
        if listing:
            url += "?list-type=2&max-keys=1000"
        u = urllib.parse.urlsplit(url)
        return self.request("GET", u.path + ("?" + u.query if u.query else ""), cleanup=cleanup,
                            base_url=f"{u.scheme}://{u.netloc}", headers=signed_headers("GET", url, self.credential), raw=True)

    def objects(self, *, cleanup=False):
        code, data, _ = self.storage(listing=True, cleanup=cleanup)
        if code != 200:
            raise Fail(f"Worker independent storage LIST: HTTP {code}")
        try:
            root = ET.fromstring(data)
            values = lambda tag: [node.text for node in root.iter() if node.tag.split("}")[-1] == tag]
            if values("IsTruncated") != ["false"]:
                raise ValueError("truncated or missing truncation marker")
            keys = values("Key")
            if any(not isinstance(k, str) or not k for k in keys) or len(keys) != len(set(keys)):
                raise ValueError("invalid or duplicate object keys")
            return set(keys)
        except (ET.ParseError, ValueError) as exc:
            raise Fail(f"Worker independent storage LIST invalid: {exc}") from exc

    def stored(self, key, expected=None, *, json_value=False):
        code, data, _ = self.storage(key)
        if code != 200:
            raise Fail(f"Worker independent storage GET {key}: HTTP {code}")
        if json_value:
            try:
                value = json.loads(data)
            except (ValueError, UnicodeError) as exc:
                raise Fail(f"Worker stored JSON invalid: {key}") from exc
            if expected is not None and not same_json(value, expected):
                raise Fail(f"Worker stored JSON mismatch: {key}")
            return value
        if data != expected:
            raise Fail(f"Worker stored bundle mismatch: {key}")
        self.ctx.metric("worker_verified_bundle_bytes", self.ctx.metrics.get("worker_verified_bundle_bytes", 0) + len(data))
        return data

    def acquire(self):
        self.credential = self.api("POST", self.path + "/storage-credentials", 201, body={"ttl_seconds": 600})
        c = self.credential
        endpoint = urllib.parse.urlsplit(c.get("endpoint", ""))
        if (c.get("worker") != self.name or c.get("bucket") != f"s3://{self.name}" or c.get("region") != "platinum"
                or not all(isinstance(c.get(k), str) and c[k] for k in ("access_key_id", "secret_access_key"))
                or endpoint.scheme not in ("http", "https") or not endpoint.netloc or endpoint.username or endpoint.password
                or endpoint.path.rstrip("/") != "/v1/worker-storage" or endpoint.query or endpoint.fragment):
            raise Fail("Worker storage credential contract mismatch")
        for path in (self.path, self.path + "/versions"):
            answer = self.api("GET", path, 404)
            if answer.get("code") != "not_found":
                raise Fail("Worker collision guard did not prove API absence")
        if self.objects():
            raise Fail("Worker collision guard found pre-existing storage; refusing ownership")
        listed = self.api("GET", "/v1/workers", 200).get("workers")
        if not isinstance(listed, list) or any(w.get("name") == self.name for w in listed):
            raise Fail("Worker collision guard found pre-existing inventory")
        self.guard()
        self.owned = True

    def upload(self, variant):
        data, man = bundle(self.name, variant), manifest(self.name, variant)
        version = version_of(data)
        prefix = f"deploy/{self.name}/{version}"
        body, content_type = multipart([("bundle", "index.js", "application/javascript", data),
                                        ("manifest", None, "application/json", json.dumps(man).encode())])
        self.pending_upload = version
        answer = self.api("POST", self.path + "/versions", 201, data=body, headers={"Content-Type": content_type})
        if not same_json(answer, {"name": self.name, "script_name": self.name, "version": version, "prefix": prefix, "bytes": len(data)}):
            raise Fail("Worker upload content-derived version/identity mismatch")
        self.pending_upload = None
        self.uploads[version] = {"data": data, "manifest": man, "prefix": prefix}
        self.verify_upload(version)
        return version

    def verify_upload(self, version):
        entry = self.uploads[version]
        self.stored(entry["prefix"] + "/index.js", entry["data"])
        self.stored(entry["prefix"] + "/manifest.json", {"schema_version": 1, "version": version, **entry["manifest"],
                    "modules": [{"name": "index.js", "bytes": len(entry["data"]), "sha256": version}]}, json_value=True)
        index = self.stored(f"versions/{version}.json", json_value=True)
        if (not isinstance(index, dict) or set(index) != {"script_name", "bytes", "uploaded_at"}
                or index["script_name"] != self.name or index["bytes"] != len(entry["data"]) or not isinstance(index["uploaded_at"], str)):
            raise Fail("Worker version index mismatch")
        try:
            if not re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z", index["uploaded_at"]):
                raise ValueError("expected UTC millisecond timestamp")
            datetime.datetime.fromisoformat(index["uploaded_at"].replace("Z", "+00:00"))
        except ValueError as exc:
            raise Fail("Worker version index uploaded_at invalid") from exc
        if "index" in entry and not same_json(entry["index"], index):
            raise Fail("Worker immutable version index changed without upload")
        entry["index"] = index

    def identity(self, active):
        entry = self.uploads[active]
        pointer = {"script_name": self.name, "version": active, "prefix": entry["prefix"], "rollout": {"percent": 100}}
        for key in ("deploy/current.json", f"deploy/{self.name}/current.json"):
            self.stored(key, pointer, json_value=True)
        one = self.api("GET", self.path, 200)
        if not same_json(one, {"name": self.name, "script_name": self.name, "version": active, "prefix": entry["prefix"], "cells": []}):
            raise Fail("Worker active identity mismatch")
        rows = self.api("GET", "/v1/workers", 200).get("workers")
        if not isinstance(rows, list) or not same_json([w for w in rows if w.get("name") == self.name], [
                {"name": self.name, "script_name": self.name, "version": active, "cells": 0}]):
            raise Fail("Worker active enumeration mismatch")
        versions = self.api("GET", self.path + "/versions", 200)
        wanted = [{"version": v, "script_name": self.name, "bytes": len(x["data"]),
                   "uploaded_at": x["index"]["uploaded_at"], "active": v == active} for v, x in self.uploads.items()]
        wanted.sort(key=lambda x: x["version"])
        wanted.sort(key=lambda x: x["uploaded_at"], reverse=True)
        if not same_json(versions, {"name": self.name, "active": active, "versions": wanted}):
            raise Fail("Worker version enumeration/index mismatch")
        for version in self.uploads:
            self.verify_upload(version)

    def activate(self, version):
        self.pending_activation = version
        answer = self.api("POST", self.path + "/activate", 200, body={"version": version})
        self.pending_activation = None
        if not same_json(answer, {"name": self.name, "script_name": self.name, "version": version, "cells": [], "restart_required": False}):
            raise Fail("Worker activation acknowledgement mismatch")
        self.identity(version)

    def cleanup(self):
        self.cleanup_deadline = time.time() + self.CLEANUP_S
        problems = []
        # The version index is the upload's last storage write. If a lost ACK did
        # not reach this commit barrier, an empty LIST cannot rule out a late write.
        uncertain = False
        if self.pending_upload:
            try:
                code, _, _ = self.storage(f"versions/{self.pending_upload}.json", cleanup=True)
                uncertain = code != 200
            except Exception:
                uncertain = True
        if self.pending_activation:
            try:
                code, raw, _ = self.storage("deploy/current.json", cleanup=True)
                pointer = json.loads(raw) if code == 200 else None
                uncertain = uncertain or not isinstance(pointer, dict) or pointer.get("version") != self.pending_activation
            except Exception:
                uncertain = True
        try:
            code, body, _ = self.request("DELETE", self.path, cleanup=True)
            if code not in (200, 404):
                problems.append(f"delete HTTP {code}")
            if code == 200 and (not isinstance(body, dict) or body.get("name") != self.name or type(body.get("deleted_objects")) is not int or body["deleted_objects"] < 1):
                problems.append("delete acknowledgement mismatch")
        except Exception as exc:
            problems.append(f"delete {type(exc).__name__}")
        try:
            for path in (self.path, self.path + "/versions"):
                answer = self.api("GET", path, 404, cleanup=True)
                if answer.get("code") != "not_found":
                    raise Fail("absence response code mismatch")
            rows = self.api("GET", "/v1/workers", 200, cleanup=True).get("workers")
            if not isinstance(rows, list) or any(w.get("name") == self.name for w in rows):
                raise Fail("owned Worker remains enumerated")
            # Read what the delete left with a credential minted after it: deleting a Worker is to revoke
            # the credentials minted before it (#3660), so the old one may be refused here.
            self.credential = self.api("POST", self.path + "/storage-credentials", 201, cleanup=True, body={"ttl_seconds": 600})
            if self.objects(cleanup=True):
                raise Fail("owned Worker storage remains")
            if uncertain:
                raise StateProbeIncomplete("lost mutation ACK has no final-write commit barrier; late storage writes unproven")
            self.ctx.metric("worker_cleanup_verified", True)
        except Exception as exc:
            problems.append(str(exc))
        if problems:
            raise Fail(f"Worker cleanup {self.name}: " + "; ".join(problems))

    def run(self):
        failure = None
        try:
            self.acquire()
            a = self.upload("A")
            self.activate(a)
            b = self.upload("B")
            if a == b:
                raise Fail("distinct Worker bundles share a content version")
            self.identity(a)  # Upload is not activation, including both storage pointers.
            self.activate(b)
            expected = {f"{x['prefix']}/{leaf}" for x in self.uploads.values() for leaf in ("index.js", "manifest.json")}
            expected.update(f"versions/{v}.json" for v in self.uploads)
            expected.update(("deploy/current.json", f"deploy/{self.name}/current.json"))
            if self.objects() != expected:
                raise Fail("Worker namespace object inventory mismatch")
            self.guard()
        except Exception as exc:
            failure = exc
        finally:
            if self.owned:
                try:
                    self.cleanup()
                except Exception as exc:
                    if failure is None:
                        failure = exc
                    else:
                        self.ctx.note(str(exc))
                        failure = Fail(f"{failure}; {exc}")
        if failure is not None:
            raise failure
        self.guard()  # Cleanup or cancellation cannot turn incomplete work into a pass.
        self.ctx.metric("worker_lifecycle_verified", True)


# Serial (2026-11-16): its measured requests take no retries, so a 429 from the org write limiter is a failure,
# and in a parallel heavy tier the other checks' writes are what trip it. An A/B ran the tier eight wide twice:
# 11 and 14 retried 429s across the tier (four wide: 3-5) and this check failed once, "Worker POST
# /v1/workers/<name>/versions: HTTP 429, expected 201"; it also failed twice at four wide. Alone it takes ~1 s.
@check("workers.lifecycle_under_load", "workers", cost="heavy", serial=True)
def lifecycle_under_load(ctx):
    """Owned A/B upload, byte-exact storage/manifest/index, activation, enumeration and proven deletion; no guest execution."""
    mutating(ctx)
    require_workers(ctx)
    WorkerLifecycle(ctx).run()


@check("workers.unfinished_upload_deleted", "workers")
def unfinished_upload_deleted(ctx):
    """An unfinished multipart upload in a Worker's folder goes with the Worker. Its parts are stored
    and billed to Platinum but are not objects, so before 2026-11-16 DELETE /v1/workers/:name deleted
    the folder's objects and left the upload in the bucket for good (and the meter, which lists
    objects, never measured it). Through the API-issued storage credential: start an upload and store
    one part (ListParts shows it), DELETE the Worker -> 200 with aborted_uploads >= 1 though the folder
    holds no object, then ListParts of that upload is 404."""
    mutating(ctx)
    require_workers(ctx)
    name = owned_name(ctx.run_id)
    path = f"/v1/workers/{name}"
    code, cred, _ = ctx.req("POST", path + "/storage-credentials", {"ttl_seconds": 600}, retry_503=False)
    if code != 201 or not isinstance(cred, dict) or not isinstance(cred.get("endpoint"), str):
        raise Fail(f"Worker storage credential: HTTP {code}")
    obj = f"{cred['endpoint'].rstrip('/')}/{name}/giga/unfinished.bin"

    def s3(method, query, data=None):
        url = obj + "?" + urllib.parse.urlencode(query)
        u = urllib.parse.urlsplit(url)
        return ctx.req(method, u.path + "?" + u.query, base_url=f"{u.scheme}://{u.netloc}", raw=True,
                       headers=signed_headers(method, url, cred), data=data, retry_503=False)

    def text(b):
        return b.decode("utf-8", "replace") if isinstance(b, (bytes, bytearray)) else str(b)

    deleted, upload = False, None
    try:
        code, b, _ = s3("POST", {"uploads": ""})
        found = re.search(r"<UploadId>([^<]+)</UploadId>", text(b))
        if code != 200 or not found:
            raise Fail(f"CreateMultipartUpload through the Worker storage gateway: HTTP {code}: {text(b)[:200]}")
        upload = found.group(1)
        code, b, _ = s3("PUT", {"partNumber": "1", "uploadId": upload}, data=b"g" * 4096)
        if code != 200:
            raise Fail(f"UploadPart: HTTP {code}: {text(b)[:200]}")
        code, b, _ = s3("GET", {"uploadId": upload})
        if code != 200 or "<Size>4096</Size>" not in text(b):
            raise Fail(f"ListParts before the delete: HTTP {code}, wanted the 4096-byte part: {text(b)[:200]}")
        code, d, _ = ctx.req("DELETE", path, retry_503=False)
        deleted = code == 200
        if code != 200 or not isinstance(d, dict):
            raise Fail(f"DELETE {path} of a folder holding only an unfinished upload: HTTP {code}, expected 200: {d}")
        if not isinstance(d.get("aborted_uploads"), int) or d["aborted_uploads"] < 1:
            raise Fail(f"DELETE {path}: aborted_uploads {d.get('aborted_uploads')!r}, expected >= 1; the upload's parts stay in the bucket")
        # The credential that started the upload may be revoked by the delete (#3660): 403 AccessDenied
        # then, NoSuchUpload before that change. Either way, one minted after the delete asks the store,
        # and the upload must be gone there.
        code, b, _ = s3("GET", {"uploadId": upload})
        if not (code == 404 or (code == 403 and "AccessDenied" in text(b))):
            raise Fail(f"ListParts with the credential minted before the delete: HTTP {code}, expected 404 NoSuchUpload or 403 AccessDenied: {text(b)[:200]}")
        code, cred2, _ = ctx.req("POST", path + "/storage-credentials", {"ttl_seconds": 600}, retry_503=False)
        if code != 201 or not isinstance(cred2, dict):
            raise Fail(f"Worker storage credential after the delete: HTTP {code}")
        url = obj + "?" + urllib.parse.urlencode({"uploadId": upload})
        u = urllib.parse.urlsplit(url)
        code, b, _ = ctx.req("GET", u.path + "?" + u.query, base_url=f"{u.scheme}://{u.netloc}", raw=True,
                             headers=signed_headers("GET", url, cred2), retry_503=False)
        if code != 404:
            raise Fail(f"ListParts after the delete: HTTP {code}, expected 404 NoSuchUpload: {text(b)[:200]}")
    finally:
        if not deleted:
            if upload:
                s3("DELETE", {"uploadId": upload})  # leave no part behind on a server without the fix
            ctx.req("DELETE", path, retry_429=True, retry_503=True)


@check("workers.credential_dies_with_worker", "workers")
def credential_dies_with_worker(ctx):
    """Deleting a Worker revokes the storage credentials minted for it before the delete. They are
    stateless and live up to 12 h, so before 2026-11-21 one minted before DELETE /v1/workers/:name
    (a deploy secret in CI, say) kept reading and writing that name's folder and re-created what the
    delete had erased. Through the API-issued credential: PUT an object, DELETE the Worker -> 200, then
    the old credential's PUT and GET -> 403 AccessDenied; a credential minted after the delete lists
    an empty folder (the refused PUT wrote nothing) and can store into the Worker of that name again."""
    mutating(ctx)
    require_workers(ctx)
    name = owned_name(ctx.run_id)
    path = f"/v1/workers/{name}"

    def mint():
        code, cred, _ = ctx.req("POST", path + "/storage-credentials", {"ttl_seconds": 600}, retry_503=False)
        if code != 201 or not isinstance(cred, dict) or not isinstance(cred.get("endpoint"), str):
            raise Fail(f"Worker storage credential: HTTP {code}")
        return cred

    def s3(cred, method, key, query=None, data=None):
        url = f"{cred['endpoint'].rstrip('/')}/{name}" + (f"/{key}" if key else "")
        if query:
            url += "?" + urllib.parse.urlencode(query)
        u = urllib.parse.urlsplit(url)
        return ctx.req(method, u.path + (("?" + u.query) if u.query else ""), base_url=f"{u.scheme}://{u.netloc}",
                       raw=True, headers=signed_headers(method, url, cred), data=data, retry_503=False)

    def text(b):
        return b.decode("utf-8", "replace") if isinstance(b, (bytes, bytearray)) else str(b)

    try:
        old = mint()
        code, b, _ = s3(old, "PUT", "giga/before.txt", data=b"before")
        if code != 200:
            raise Fail(f"PUT through the Worker storage gateway: HTTP {code}: {text(b)[:200]}")
        code, d, _ = ctx.req("DELETE", path, retry_503=False)
        if code != 200 or not isinstance(d, dict) or d.get("deleted_objects", 0) < 1:
            raise Fail(f"DELETE {path}: HTTP {code}: {d}")
        for method, key, data in (("PUT", "giga/after.txt", b"written behind the delete"), ("GET", "giga/before.txt", None)):
            code, b, _ = s3(old, method, key, data=data)
            if code != 403 or "AccessDenied" not in text(b):
                raise Fail(f"{method} {key} with the credential minted before the delete: HTTP {code}, expected 403 AccessDenied: {text(b)[:200]}")
        new = mint()
        code, b, _ = s3(new, "GET", "", {"list-type": "2"})
        if code != 200 or "<Key>" in text(b):
            raise Fail(f"LIST with a credential minted after the delete: HTTP {code}, expected an empty folder: {text(b)[:300]}")
        code, b, _ = s3(new, "PUT", "giga/again.txt", data=b"again")
        if code != 200:
            raise Fail(f"PUT with a credential minted after the delete: HTTP {code}: {text(b)[:200]}")
    finally:
        ctx.req("DELETE", path, retry_429=True, retry_503=True)


@check("workers.storage_subresource_refused", "workers")
def storage_subresource_refused(ctx):
    """The Worker storage gateway forwards an object get/put/list/delete and a multipart upload, and no
    other S3 sub-resource. Before 2026-11-18 it checked the method only, so a Worker storage credential
    could `PUT <key>?acl` (make an object of Platinum's shared bucket public), `?retention` (lock it past
    the Worker's and the org's deletion), `?tagging`, or read the bucket's `?policy` / `?acl`. Through the
    API-issued credential: PUT an object (200), then each sub-resource request -> 403 AccessDenied, and a
    PUT with an object-lock header -> refused before it is stored; a plain GET still answers the bytes."""
    mutating(ctx)
    require_workers(ctx)
    name = owned_name(ctx.run_id)
    path = f"/v1/workers/{name}"
    code, cred, _ = ctx.req("POST", path + "/storage-credentials", {"ttl_seconds": 600}, retry_503=False)
    if code != 201 or not isinstance(cred, dict) or not isinstance(cred.get("endpoint"), str):
        raise Fail(f"Worker storage credential: HTTP {code}")
    base = f"{cred['endpoint'].rstrip('/')}/{name}"

    def s3(method, key, query=None, data=None, extra=None):
        url = f"{base}/{key}" if key else base
        if query:
            url += "?" + urllib.parse.urlencode(query)
        u = urllib.parse.urlsplit(url)
        headers = signed_headers(method, url, cred)
        if extra:
            headers.update(extra)
        return ctx.req(method, u.path + (("?" + u.query) if u.query else ""), base_url=f"{u.scheme}://{u.netloc}",
                       raw=True, headers=headers, data=data, retry_503=False)

    def text(b):
        return b.decode("utf-8", "replace") if isinstance(b, (bytes, bytearray)) else str(b)

    try:
        code, b, _ = s3("PUT", "giga/subres.txt", data=b"giga-subres")
        if code != 200:
            raise Fail(f"PUT through the Worker storage gateway: HTTP {code}: {text(b)[:200]}")
        tagging = b"<Tagging><TagSet><Tag><Key>a</Key><Value>b</Value></Tag></TagSet></Tagging>"
        for method, key, query, data in (
            ("PUT", "giga/subres.txt", {"tagging": ""}, tagging),
            ("PUT", "giga/subres.txt", {"acl": ""}, b"<AccessControlPolicy/>"),
            ("PUT", "giga/subres.txt", {"retention": ""}, b"<Retention><Mode>COMPLIANCE</Mode></Retention>"),
            ("GET", "giga/subres.txt", {"tagging": ""}, None),
            ("GET", "", {"policy": ""}, None),
            ("GET", "", {"acl": ""}, None),
        ):
            code, b, _ = s3(method, key, query, data)
            what = f"{method} {key or '<bucket>'}?{next(iter(query))}"
            if code != 403 or "AccessDenied" not in text(b):
                raise Fail(f"{what} through the Worker storage gateway: HTTP {code}, expected 403 AccessDenied: {text(b)[:200]}")
        code, b, _ = s3("PUT", "giga/locked.txt", data=b"x",
                        extra={"x-amz-object-lock-mode": "COMPLIANCE", "x-amz-object-lock-retain-until-date": "2099-01-01T00:00:00Z"})
        if code < 400:
            raise Fail(f"PUT with an object-lock header: HTTP {code}, expected a refusal")
        code, b, _ = s3("GET", "giga/subres.txt")
        if code != 200 or text(b) != "giga-subres":
            raise Fail(f"a plain GET after the refusals: HTTP {code}: {text(b)[:200]}")
    finally:
        ctx.req("DELETE", path, retry_429=True, retry_503=True)


@check("workers.storage_key_with_orgs", "workers")
def storage_key_with_orgs(ctx):
    """A Worker may name an object with `orgs/` inside it (`users/orgs/acme.json`). The gateway's
    leak backstop read whole responses for `orgs/`, so before 2026-11-20 completing a multipart upload
    of such a key answered 502 after the object was written, and a GET of a missing one answered 502
    instead of NoSuchKey (#3630). Through the API-issued storage credential: PUT two such keys (one
    spelled like another tenant's path), LIST shows both exactly and no platform prefix, a multipart
    upload of one completes 200 with its own key and the object reads back, and a missing one is 404
    NoSuchKey."""
    mutating(ctx)
    require_workers(ctx)
    name = owned_name(ctx.run_id)
    path = f"/v1/workers/{name}"
    code, cred, _ = ctx.req("POST", path + "/storage-credentials", {"ttl_seconds": 600}, retry_503=False)
    if code != 201 or not isinstance(cred, dict) or not isinstance(cred.get("endpoint"), str):
        raise Fail(f"Worker storage credential: HTTP {code}")
    base = f"{cred['endpoint'].rstrip('/')}/{name}"

    def s3(method, key, query=None, data=None):
        url = f"{base}/{key}" if key else base
        if query:
            url += "?" + urllib.parse.urlencode(query)
        u = urllib.parse.urlsplit(url)
        return ctx.req(method, u.path + (("?" + u.query) if u.query else ""), base_url=f"{u.scheme}://{u.netloc}",
                       raw=True, headers=signed_headers(method, url, cred), data=data, retry_503=False)

    def text(b):
        return b.decode("utf-8", "replace") if isinstance(b, (bytes, bytearray)) else str(b)

    def no_fence(what, body):
        # The guest sees keys relative to its own folder; the platform's org/worker prefix never reaches it.
        if f"workers/{name}/" in body:
            raise Fail(f"{what}: the platform prefix reached the Worker: {body[:300]}")

    mine = ("giga/users/orgs/acme.json", "giga/orgs/org_x/workers/y/k")
    upload = None
    try:
        for key in mine:
            code, b, _ = s3("PUT", key, data=key.encode())
            if code != 200:
                raise Fail(f"PUT {key}: HTTP {code}: {text(b)[:200]}")
        code, b, _ = s3("GET", "", {"list-type": "2", "prefix": "giga/"})
        if code != 200:
            raise Fail(f"LIST of keys with orgs/ inside them: HTTP {code}, expected 200: {text(b)[:200]}")
        for key in mine:
            if f"<Key>{key}</Key>" not in text(b):
                raise Fail(f"LIST lost {key}: {text(b)[:300]}")
        no_fence("LIST", text(b))
        big = "giga/orgs/big.bin"
        code, b, _ = s3("POST", big, {"uploads": ""})
        found = re.search(r"<UploadId>([^<]+)</UploadId>", text(b))
        if code != 200 or not found:
            raise Fail(f"CreateMultipartUpload of {big}: HTTP {code}: {text(b)[:200]}")
        upload = found.group(1)
        code, b, _ = s3("PUT", big, {"partNumber": "1", "uploadId": upload}, data=b"o" * 4096)
        if code != 200:
            raise Fail(f"UploadPart: HTTP {code}: {text(b)[:200]}")
        code, b, _ = s3("GET", big, {"uploadId": upload})
        etag = re.search(r"<ETag>([^<]+)</ETag>", text(b))
        if code != 200 or not etag:
            raise Fail(f"ListParts: HTTP {code}: {text(b)[:200]}")
        done = (f"<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>{etag.group(1)}</ETag></Part>"
                f"</CompleteMultipartUpload>").encode()
        code, b, _ = s3("POST", big, {"uploadId": upload}, data=done)
        if code != 200 or f"<Key>{big}</Key>" not in text(b):
            raise Fail(f"CompleteMultipartUpload of {big}: HTTP {code}, expected 200 naming the key: {text(b)[:300]}")
        upload = None
        no_fence("CompleteMultipartUpload", text(b))
        code, b, _ = s3("GET", big)
        if code != 200 or len(b) != 4096:
            raise Fail(f"GET {big} after completing: HTTP {code}, {len(b)} bytes, expected 4096")
        code, b, _ = s3("GET", "giga/orgs/gone.json")
        if code != 404 or "NoSuchKey" not in text(b):
            raise Fail(f"GET of a missing key with orgs/ inside it: HTTP {code}, expected 404 NoSuchKey: {text(b)[:200]}")
        no_fence("NoSuchKey", text(b))
    finally:
        if upload:
            s3("DELETE", "giga/orgs/big.bin", {"uploadId": upload})
        ctx.req("DELETE", path, retry_429=True, retry_503=True)


def _edge_get(url, timeout=20):
    """(status, body) of an unauthenticated GET of a preview URL; a reset or timeout is (0, reason)."""
    req = urllib.request.Request(url, headers={"User-Agent": "giga-eval/1"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace")[:200]
    except Exception as e:  # noqa: BLE001
        return 0, str(e)[:200]


@check("workers.cell_serves_activated_version", "workers", cost="heavy", serial=True)
def cell_serves_activated_version(ctx):
    """A real cell serves the Worker version the API activated, and follows the next activation.
    A cell's celld reads deploy/current.json, the manifest and the bundle, and takes its lease with
    conditional writes, all through its host's storage gateway (cell_s3_forward.go): a cell that
    answers with the activated bundle's text proves that path end to end, through the edge. Upload
    and activate A, boot a cell for the Worker, expose :8080, GET -> "<name>:A"; upload and activate
    B -> the same cell answers "<name>:B" within its pointer poll. Skipped where there is no
    pt-celld runner (the load lane)."""
    mutating(ctx)
    require_workers(ctx)
    name = owned_name(ctx.run_id)
    path = f"/v1/workers/{name}"
    sid = None

    def deploy(variant):
        data, man = bundle(name, variant), manifest(name, variant)
        body, content_type = multipart([("bundle", "index.js", "application/javascript", data),
                                        ("manifest", None, "application/json", json.dumps(man).encode())])
        code, up, _ = ctx.req("POST", path + "/versions", data=body, headers={"Content-Type": content_type}, retry_503=False)
        if code != 201 or not isinstance(up, dict) or not up.get("version"):
            raise Fail(f"Worker upload {variant}: HTTP {code}: {str(up)[:200]}")
        code, act, _ = ctx.req("POST", path + "/activate", {"version": up["version"]}, retry_503=False)
        if code != 200:
            raise Fail(f"Worker activate {variant}: HTTP {code}: {str(act)[:200]}")

    def serves(url, want, within_s):
        t0, last = time.time(), None
        while time.time() - t0 < within_s:
            last = _edge_get(url)
            if last == (200, want):
                return round((time.time() - t0) * 1000)
            time.sleep(2)
        raise Fail(f"the cell did not answer {want!r} within {within_s} s; last: HTTP {last[0]} {last[1][:120]!r}")

    try:
        deploy("A")
        code, c, _ = ctx.req("POST", "/v1/sandboxes", {"runtime": "cell", "worker": name, "template": "pt-celld"}, retry_503=False)
        if code == 404 and isinstance(c, dict) and c.get("code") == "template_not_found":
            raise Skip("no pt-celld runner here")
        if code == 503:
            raise Skip(f"no room for a cell here: {str(c)[:160]}")
        if code not in (200, 201) or not isinstance(c, dict) or not c.get("id"):
            raise Fail(f"cell create: HTTP {code}: {str(c)[:200]}")
        sid = c["id"]
        t0, state = time.time(), None
        while time.time() - t0 < 180:
            code, row, _ = ctx.req("GET", f"/v1/sandboxes/{sid}")
            state = (row or {}).get("state") if isinstance(row, dict) else None
            if state == "running":
                break
            if state in ("failed-start", "error", "deleted"):
                raise Fail(f"cell {sid} went {state}: {str((row or {}).get('error_message') or (row or {}).get('errorMessage'))[:200]}")
            time.sleep(2)
        if state != "running":
            raise Fail(f"cell {sid} not running after 180 s (state {state})")
        ctx.time("cell_create_to_running", (time.time() - t0) * 1000)
        code, ex, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/expose", {"port": 8080})
        if code != 200 or not isinstance(ex, dict) or not ex.get("url"):
            raise Fail(f"expose 8080 on the cell: HTTP {code}: {str(ex)[:200]}")
        url = ex["url"]
        if not gutil.resolvable(url):
            raise Skip(f"preview host of {url.split('/')[2][:60]} does not resolve from this runner")
        ctx.time("cell_first_answer", serves(url, f"{name}:A", 120))
        deploy("B")
        ctx.time("cell_adopts_activation", serves(url, f"{name}:B", 120))
    finally:
        if sid:
            ctx.req("DELETE", f"/v1/sandboxes/{sid}", retry_429=True, retry_503=True)
        ctx.req("DELETE", path, retry_429=True, retry_503=True)
