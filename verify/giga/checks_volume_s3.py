"""The volume S3 API (/v1/s3) as an S3 client sees it: credentials from the API key, a volume as a
bucket, objects written, read (whole and ranged), listed in S3 byte order, copied, uploaded in
parts, and deleted, and a wrong secret refused. Signed here with SigV4 from the standard library,
so the check needs no S3 SDK on the runner."""
from __future__ import annotations

import datetime as dt
import hashlib
import hmac
import os
import re
import urllib.parse

import gutil as g
from checks_deep_template import rq
from checks_deep_volumes import _VOL, MIB, Vols
from core import Fail, Skip, check

_ENC = lambda s: urllib.parse.quote(s, safe="-_.~")


def _signer(ctx, akid, secret):
    """call(method, "/bucket/key?query", body, headers) -> (status, body, headers), SigV4 over /v1/s3."""
    base = urllib.parse.urlparse(ctx.t.api)

    def call(method, path, body=b"", headers=None):
        p, _, qs = path.partition("?")
        canon_path = "/v1/s3" + "/".join(_ENC(seg) for seg in p.split("/"))
        pairs = sorted((_ENC(k), _ENC(v)) for k, v in urllib.parse.parse_qsl(qs, keep_blank_values=True))
        cq = "&".join(f"{k}={v}" for k, v in pairs)
        now = dt.datetime.now(dt.timezone.utc)
        amz, day = now.strftime("%Y%m%dT%H%M%SZ"), now.strftime("%Y%m%d")
        h = {"host": base.netloc, "x-amz-date": amz, "x-amz-content-sha256": hashlib.sha256(body).hexdigest(),
             **{k.lower(): v for k, v in (headers or {}).items()}}
        signed = ";".join(sorted(h))
        canon = "\n".join([method, canon_path, cq, "".join(f"{k}:{h[k].strip()}\n" for k in sorted(h)), signed, h["x-amz-content-sha256"]])
        scope = f"{day}/auto/s3/aws4_request"
        sts = f"AWS4-HMAC-SHA256\n{amz}\n{scope}\n{hashlib.sha256(canon.encode()).hexdigest()}"
        k = ("AWS4" + secret).encode()
        for part in (day, "auto", "s3", "aws4_request"):
            k = hmac.new(k, part.encode(), hashlib.sha256).digest()
        sig = hmac.new(k, sts.encode(), hashlib.sha256).hexdigest()
        out = {kk: vv for kk, vv in h.items() if kk != "host"}
        out["Authorization"] = f"AWS4-HMAC-SHA256 Credential={akid}/{scope}, SignedHeaders={signed}, Signature={sig}"
        url = f"{ctx.t.api}{canon_path}" + (f"?{cq}" if cq else "")
        return rq(ctx, method, url, data=body if method in ("PUT", "POST") else None, headers=out, timeout=120, absolute=True)

    return call


def _code(body):
    m = re.search(rb"<Code>([^<]*)</Code>", body or b"")
    return m.group(1).decode() if m else None


@check("volume.s3.object_roundtrip", "volume", kind="correctness", needs=("fleet",))
def s3_roundtrip(ctx):
    """POST /v1/volumes/s3-credentials, then through /v1/s3: put, head (ETag, length), get whole and
    ranged, list in byte order with and without a delimiter, copy, a two-part multipart upload read
    back exactly, delete (batch), and a wrong secret refused with SignatureDoesNotMatch."""
    code, cred, _ = ctx.req("POST", "/v1/volumes/s3-credentials", {})
    if code == 404 and ctx.req("GET", "/v1/volumes?limit=1")[0] == 404:
        raise Skip(f"volumes are not enabled for this org on {ctx.t.name}")
    if code == 400:
        raise Skip("the eval credential is not an API key; S3 credentials are made from one")
    if code != 200 or not isinstance(cred, dict) or not cred.get("secret_access_key"):
        raise Fail(f"s3-credentials -> {code}: {str(cred)[:160]}")
    s3 = _signer(ctx, cred["access_key_id"], cred["secret_access_key"])
    bad = []
    with _VOL:
        vols = Vols(ctx)
        try:
            v, made = vols.make("s3", type=None)
            data = os.urandom(300_000)
            code, _, h = s3("PUT", f"/{v}/docs/a.bin", data)
            if code != 200 or not h.get("etag"):
                raise Fail(f"PutObject -> {code}")
            etag = h["etag"]
            for k in ("docs/a-2/x", "docs/a/b", "docs/z"):
                if s3("PUT", f"/{v}/{k}", k.encode())[0] != 200:
                    bad.append(f"PutObject {k} failed")
            code, _, h = s3("HEAD", f"/{v}/docs/a.bin")
            if code != 200 or h.get("etag") != etag or h.get("content-length") != str(len(data)):
                bad.append(f"HeadObject -> {code} etag={h.get('etag')} length={h.get('content-length')}")
            code, body, _ = s3("GET", f"/{v}/docs/a.bin")
            if code != 200 or body != data:
                bad.append(f"GetObject -> {code}, {len(body)} bytes, equal={body == data}")
            code, body, h = s3("GET", f"/{v}/docs/a.bin", headers={"Range": "bytes=100-199"})
            if code != 206 or body != data[100:200]:
                bad.append(f"ranged GetObject -> {code} {len(body)} bytes {h.get('content-range')}")
            code, body, _ = s3("GET", f"/{v}?list-type=2&prefix=docs/")
            keys = re.findall(rb"<Key>([^<]*)</Key>", body)
            if keys != [b"docs/a-2/x", b"docs/a.bin", b"docs/a/b", b"docs/z"]:
                bad.append(f"ListObjectsV2 order -> {code} {keys}")
            code, body, _ = s3("GET", f"/{v}?list-type=2&prefix=docs/&delimiter=/")
            if re.findall(rb"<CommonPrefixes><Prefix>([^<]*)</Prefix>", body) != [b"docs/a-2/", b"docs/a/"]:
                bad.append(f"ListObjectsV2 delimiter -> {code} {body[:200]!r}")
            if s3("PUT", f"/{v}/copy.bin", headers={"x-amz-copy-source": f"/{v}/docs/a.bin"})[0] != 200 or s3("GET", f"/{v}/copy.bin")[1] != data:
                bad.append("CopyObject did not copy the bytes")
            # Never versioned: versionId=null is the current object, any other id is refused.
            if s3("GET", f"/{v}/docs/a.bin?versionId=null")[1] != data:
                bad.append("GetObject versionId=null did not read the current object")
            for m, p, hd in (("GET", f"/{v}/docs/a.bin?versionId=old", None), ("DELETE", f"/{v}/docs/a.bin?versionId=old", None),
                             ("PUT", f"/{v}/copy2.bin", {"x-amz-copy-source": f"/{v}/docs/a.bin?versionId=old"})):
                code, body, _ = s3(m, p, headers=hd)
                if code != 400 or _code(body) != "InvalidArgument":
                    bad.append(f"{m} with versionId=old -> {code} {_code(body)}, want 400 InvalidArgument")
            part1, part2 = os.urandom(MIB * 5), os.urandom(12345)
            code, body, _ = s3("POST", f"/{v}/big.bin?uploads")
            m = re.search(rb"<UploadId>([^<]+)</UploadId>", body)
            if code != 200 or not m:
                raise Fail(f"CreateMultipartUpload -> {code} {body[:160]!r}")
            uid = m.group(1).decode()
            etags = [s3("PUT", f"/{v}/big.bin?partNumber={n}&uploadId={uid}", p)[2].get("etag") for n, p in ((1, part1), (2, part2))]
            done = "".join(f"<Part><PartNumber>{n}</PartNumber><ETag>{e}</ETag></Part>" for n, e in zip((1, 2), etags))
            code, body, _ = s3("POST", f"/{v}/big.bin?uploadId={uid}", f"<CompleteMultipartUpload>{done}</CompleteMultipartUpload>".encode())
            if code != 200 or _code(body):
                bad.append(f"CompleteMultipartUpload -> {code} {body[:200]!r}")
            elif s3("GET", f"/{v}/big.bin")[1] != part1 + part2:
                bad.append("the multipart object does not read back as its parts")
            if made.get("type") == "sharedfs":
                # One PutObject past the 128 MiB request cap: a shared volume's file write streams.
                # Before: 413 at ingress with a Content-Length, 503 with an aws-chunked stream.
                huge = os.urandom(129 * MIB)
                code, body, _ = s3("PUT", f"/{v}/huge.bin", huge)
                hcode, _, h = s3("HEAD", f"/{v}/huge.bin")
                if code != 200 or hcode != 200 or h.get("content-length") != str(len(huge)):
                    bad.append(f"a 129 MiB PutObject -> {code} {_code(body)}, HEAD {hcode} length={h.get('content-length')}")
                del huge
            # A signed "content-length: 0" on a DELETE (the CRT transfer client's shape), which a
            # proxy in front of the API may drop. Before: 403 "not signed with AWS Signature Version 4".
            s3("PUT", f"/{v}/crt.txt", b"crt")
            code, body, _ = s3("DELETE", f"/{v}/crt.txt", headers={"content-length": "0"})
            if code != 204:
                bad.append(f"DeleteObject with a signed content-length: 0 -> {code} {_code(body)}")
            wrong = _signer(ctx, cred["access_key_id"], "0" * 64)
            code, body, _ = wrong("GET", f"/{v}/docs/a.bin")
            if code != 403 or _code(body) != "SignatureDoesNotMatch":
                bad.append(f"a wrong secret -> {code} {_code(body)}")
            keys = ["docs/a.bin", "docs/a-2/x", "docs/a/b", "docs/z", "copy.bin", "big.bin"] + (["huge.bin"] if made.get("type") == "sharedfs" else [])
            xml = "<Delete>" + "".join(f"<Object><Key>{k}</Key></Object>" for k in keys) + "</Delete>"
            code, body, _ = s3("POST", f"/{v}?delete", xml.encode())
            if code != 200 or body.count(b"<Deleted>") != len(keys):
                bad.append(f"DeleteObjects -> {code} {body[:200]!r}")
            code, body, _ = s3("GET", f"/{v}?list-type=2")
            if b"<Key>" in body:
                bad.append("keys left after DeleteObjects")
        finally:
            vols.cleanup()
    if bad:
        raise Fail("; ".join(bad))


@check("volume.s3.block_rehash_past_one_put", "volume", kind="correctness", cost="heavy", needs=("fleet",))
def s3_block_rehash_past_one_put(ctx):
    """Past one single PUT (64 MiB) on a block volume, a write whose block hashes the server must
    compute itself: a CompleteMultipartUpload of unaligned parts, then a CopyObject of that object
    into another volume. Both read back exactly. Before: the second read of the hashed source
    reopened itself without end, the call never answered and the control plane's event loop stalled."""
    code, cred, _ = ctx.req("POST", "/v1/volumes/s3-credentials", {})
    if code == 404 and ctx.req("GET", "/v1/volumes?limit=1")[0] == 404:
        raise Skip(f"volumes are not enabled for this org on {ctx.t.name}")
    if code == 400:
        raise Skip("the eval credential is not an API key; S3 credentials are made from one")
    if code != 200 or not isinstance(cred, dict) or not cred.get("secret_access_key"):
        raise Fail(f"s3-credentials -> {code}: {str(cred)[:160]}")
    s3 = _signer(ctx, cred["access_key_id"], cred["secret_access_key"])
    bad = []
    with _VOL:
        vols = Vols(ctx)
        try:
            a, _ = vols.make("s3rh")
            b, _ = vols.make("s3rh2")
            # Every part but the last is not a whole number of 1 MiB blocks: the parts' own
            # hashes are not the file's, so the server hashes the file, then reads it again.
            parts = [os.urandom(33 * MIB + 1), os.urandom(33 * MIB), os.urandom(MIB)]
            code, body, _ = s3("POST", f"/{a}/big.bin?uploads")
            m = re.search(rb"<UploadId>([^<]+)</UploadId>", body)
            if code != 200 or not m:
                raise Fail(f"CreateMultipartUpload -> {code} {body[:160]!r}")
            uid = m.group(1).decode()
            etags = []
            for n, p in enumerate(parts, 1):
                code, body, h = s3("PUT", f"/{a}/big.bin?partNumber={n}&uploadId={uid}", p)
                if code != 200 or not h.get("etag"):
                    raise Fail(f"UploadPart {n} -> {code} {_code(body)}")
                etags.append(h["etag"])
            done = "".join(f"<Part><PartNumber>{n}</PartNumber><ETag>{e}</ETag></Part>" for n, e in enumerate(etags, 1))
            code, body, _ = s3("POST", f"/{a}/big.bin?uploadId={uid}", f"<CompleteMultipartUpload>{done}</CompleteMultipartUpload>".encode())
            data = b"".join(parts)
            del parts
            if code != 200 or _code(body):
                raise Fail(f"an unaligned {len(data) // MIB} MiB CompleteMultipartUpload -> {code} {body[:200]!r}")
            if s3("GET", f"/{a}/big.bin")[1] != data:
                bad.append("the unaligned multipart object does not read back as its parts")
            code, body, _ = s3("PUT", f"/{b}/copy.bin", headers={"x-amz-copy-source": f"/{a}/big.bin"})
            if code != 200 or _code(body):
                bad.append(f"a {len(data) // MIB} MiB CopyObject into another volume -> {code} {_code(body)}")
            elif s3("GET", f"/{b}/copy.bin")[1] != data:
                bad.append("the copy in the other volume does not read back as its source")
        finally:
            vols.cleanup()
    if bad:
        raise Fail("; ".join(bad))
