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


def _signer(ctx, akid, secret, root="/v1/s3"):
    """call(method, "/bucket/key?query", body, headers) -> (status, body, headers), SigV4 over /v1/s3."""
    base = urllib.parse.urlparse(ctx.t.api)

    def call(method, path, body=b"", headers=None):
        p, _, qs = path.partition("?")
        canon_path = root + "/".join(_ENC(seg) for seg in p.split("/"))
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


def _list_tree(s3, v):
    """90 keys in 36 nested folders, with names that sort around "/": listed whole, in pages of 7, under a
    prefix and after a key, each against a plain sort of the keys. Returns what is wrong."""
    from concurrent.futures import ThreadPoolExecutor

    keys = [f"t/a{i}{sep}b{j}/f{k}" for i in range(6) for sep in ("/", "-", ".") for j in range(2) for k in range(2)]
    keys += [f"t/a{i}.txt" for i in range(6)] + [f"t/a{i}/z" for i in range(6)] + ["t/a", "t0", "\u00e9/x", "z", "a", "t/a1!/q"]
    with ThreadPoolExecutor(4) as ex:
        codes = list(ex.map(lambda k: s3("PUT", f"/{v}/{k}", b"x")[0], keys))
    if set(codes) != {200}:
        raise Fail(f"PutObject -> {sorted(set(codes))}")
    want = sorted(keys, key=lambda k: k.encode())

    def listed(q, size):
        got, token = [], None
        for _ in range(len(keys) + 2):
            code, body, _h = s3("GET", f"/{v}?list-type=2&max-keys={size}{q}" + (f"&continuation-token={token}" if token else ""))
            if code != 200:
                raise Fail(f"ListObjectsV2 {q} -> {code} {_code(body)}")
            got += [k.decode() for k in re.findall(rb"<Key>([^<]*)</Key>", body)]
            m = re.search(rb"<NextContinuationToken>([^<]+)<", body)
            if not m:
                return got
            token = m.group(1).decode()
        raise Fail(f"ListObjectsV2 {q} in pages of {size} does not end")

    bad = []
    for name, q, w in (("all", "", want), ("a prefix", "&prefix=t/a1", [k for k in want if k.startswith("t/a1")]),
                       ("after a key", "&start-after=t/a3-b1/f0", [k for k in want if k.encode() > b"t/a3-b1/f0"])):
        for size in (1000, 7):
            got = listed(q, size)
            if got != w:
                bad.append(f"{name} in pages of {size}: {len(got)} keys, want {len(w)}; first difference {next((p for p in zip(got, w) if p[0] != p[1]), None)}")
    return bad


@check("volume.s3.list_tree", "volume", kind="correctness", needs=("fleet",))
def s3_list_tree(ctx):
    """A recursive ListObjectsV2 of a tree of small folders gives every key once, in S3 byte order, whole and
    in small pages. Folders are read side by side, so the order is the thing to hold."""
    code, cred, _ = ctx.req("POST", "/v1/volumes/s3-credentials", {})
    if code == 404 and ctx.req("GET", "/v1/volumes?limit=1")[0] == 404:
        raise Skip(f"volumes are not enabled for this org on {ctx.t.name}")
    if code == 400:
        raise Skip("the eval credential is not an API key; S3 credentials are made from one")
    if code != 200 or not isinstance(cred, dict) or not cred.get("secret_access_key"):
        raise Fail(f"s3-credentials -> {code}: {str(cred)[:160]}")
    s3 = _signer(ctx, cred["access_key_id"], cred["secret_access_key"])
    with _VOL:
        vols = Vols(ctx)
        try:
            v, _ = vols.make("s3lt", type=None)
            bad = _list_tree(s3, v)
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


def _bulk_delete(s3, v, history):
    """300 keys in 30 folders of block volume `v`, one DeleteObjects over them with a key that is not
    there, a folder that keeps a file, and a repeat. Every key is answered, only what was named goes,
    and the history grows by one commit. `history()` is how many commits it holds. Returns what is wrong."""
    from concurrent.futures import ThreadPoolExecutor

    bad, keys = [], [f"d{i % 30:02d}/f{i:03d}" for i in range(300)]
    with ThreadPoolExecutor(4) as ex:
        codes = list(ex.map(lambda k: s3("PUT", f"/{v}/{k}", k.encode())[0], [*keys, "d00/keep"]))
    if set(codes) != {200}:
        raise Fail(f"PutObject -> {sorted(set(codes))}")
    before = history()
    named = [*keys, keys[0], "not/there", "d00/"]
    body = "<Delete>" + "".join(f"<Object><Key>{k}</Key></Object>" for k in named) + "</Delete>"
    code, out, _ = s3("POST", f"/{v}?delete", body.encode())
    if code != 200 or b"<Error>" in out or out.count(b"<Deleted>") != len(named):
        bad.append(f"DeleteObjects of {len(named)} keys -> {code}, {out.count(b'<Deleted>')} deleted: {out[:160]!r}")
    left = re.findall(rb"<Key>([^<]*)</Key>", s3("GET", f"/{v}?list-type=2")[1])
    if left != [b"d00/keep"]:
        bad.append(f"after DeleteObjects the bucket lists {len(left)} keys {left[:3]}, want only d00/keep")
    grew = history() - before
    if grew != 1:
        bad.append(f"one DeleteObjects made {grew} commits, want 1")
    return bad


@check("volume.s3.block_bulk_delete", "volume", kind="correctness", needs=("fleet",))
def s3_block_bulk_delete(ctx):
    """DeleteObjects on a Disk takes its keys out in one commit. Before: a commit a key, and a merge
    for each delete that lost the race to the head, so 1000 keys were 1500 commits."""
    code, cred, _ = ctx.req("POST", "/v1/volumes/s3-credentials", {})
    if code == 404 and ctx.req("GET", "/v1/volumes?limit=1")[0] == 404:
        raise Skip(f"volumes are not enabled for this org on {ctx.t.name}")
    if code == 400:
        raise Skip("the eval credential is not an API key; S3 credentials are made from one")
    if code != 200 or not isinstance(cred, dict) or not cred.get("secret_access_key"):
        raise Fail(f"s3-credentials -> {code}: {str(cred)[:160]}")
    s3 = _signer(ctx, cred["access_key_id"], cred["secret_access_key"])

    def history(v):
        code, page, _ = ctx.req("GET", f"/v1/volumes/{v}/commits?limit=1")
        if code != 200 or not page.get("commits"):
            raise Fail(f"GET commits -> {code} {str(page)[:160]}")
        return page["commits"][0]["seq"]

    with _VOL:
        vols = Vols(ctx)
        try:
            v, _ = vols.make("s3bd")
            bad = _bulk_delete(s3, v, lambda: history(v))
        finally:
            vols.cleanup()
    if bad:
        raise Fail("; ".join(bad))


@check("volume.s3.object_store", "volume", kind="correctness", needs=("fleet",))
def s3_object_store(ctx):
    """What an S3 app moving its object store onto a volume relies on: Content-Type and x-amz-meta-*
    stored and answered on a key with no extension; If-None-Match: * publishes once (412 on the
    repeat); HEAD with x-amz-checksum-mode: ENABLED returns the x-amz-checksum-sha256 the PUT was
    verified against; a CORS rule set with PutBucketCors answers an OPTIONS preflight for its origin
    before auth (and refuses another origin); a lifecycle rule reads back; the bucket's upload limits
    refuse a wrong Content-Type; and a scoped credential (POST /v1/volumes/s3-credentials with a
    volume) reaches its prefix and is refused outside it. Before: application/octet-stream and no
    metadata on every read, no checksum, OPTIONS 403 always, ?cors and ?lifecycle 501, credentials
    org-wide only."""
    import base64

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
            v, _ = vols.make("s3os", type=None)
            data = os.urandom(20_000)
            sha = base64.b64encode(hashlib.sha256(data).digest()).decode()
            code, body, h = s3("PUT", f"/{v}/att/9f8e7d", data, {"content-type": "application/json", "x-amz-meta-owner": "u-1",
                                                                "x-amz-checksum-sha256": sha, "if-none-match": "*"})
            if code != 200:
                raise Fail(f"PutObject with metadata and a checksum -> {code} {_code(body)}")
            code, _, h = s3("HEAD", f"/{v}/att/9f8e7d", headers={"x-amz-checksum-mode": "ENABLED"})
            got = (h.get("content-type"), h.get("x-amz-meta-owner"), h.get("x-amz-checksum-sha256"))
            if code != 200 or got != ("application/json", "u-1", sha):
                bad.append(f"HeadObject -> {code} {got}, want application/json, u-1 and the PUT's sha256")
            code, body, _ = s3("PUT", f"/{v}/att/9f8e7d", data, {"if-none-match": "*"})
            if code != 412:
                bad.append(f"a second If-None-Match: * PutObject -> {code} {_code(body)}, want 412")
            cors = ("<CORSConfiguration><CORSRule><AllowedOrigin>https://giga.example</AllowedOrigin><AllowedMethod>PUT</AllowedMethod>"
                    "<AllowedHeader>*</AllowedHeader></CORSRule></CORSConfiguration>").encode()
            code, body, _ = s3("PUT", f"/{v}?cors", cors)
            if code != 200:
                bad.append(f"PutBucketCors -> {code} {_code(body)}")
            day = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%d")
            q = urllib.parse.urlencode({"X-Amz-Credential": f"{cred['access_key_id']}/{day}/auto/s3/aws4_request"})
            pre = lambda origin: rq(ctx, "OPTIONS", f"{ctx.t.api}/v1/s3/{v}/up/x?{q}", absolute=True,
                                     headers={"Origin": origin, "Access-Control-Request-Method": "PUT", "Access-Control-Request-Headers": "content-type"})
            code, _, h = pre("https://giga.example")
            if code != 200 or h.get("access-control-allow-origin") != "https://giga.example":
                bad.append(f"preflight from the allowed origin -> {code} {h.get('access-control-allow-origin')}")
            if pre("https://other.example")[0] != 403:
                bad.append("a preflight from another origin was not refused")
            lc = ("<LifecycleConfiguration><Rule><Filter><Prefix>tmp/</Prefix></Filter><Status>Enabled</Status>"
                  "<Expiration><Days>30</Days></Expiration></Rule></LifecycleConfiguration>").encode()
            code, body, _ = s3("PUT", f"/{v}?lifecycle", lc)
            if code != 200 or b"<Days>30</Days>" not in s3("GET", f"/{v}?lifecycle")[1]:
                bad.append(f"PutBucketLifecycleConfiguration -> {code} {_code(body)}, or it does not read back")
            code, cfg, _ = ctx.req("PATCH", f"/v1/volumes/{v}/s3-config", {"upload": {"content_types": ["image/*"]}})
            if code != 200:
                bad.append(f"PATCH s3-config -> {code} {str(cfg)[:120]}")
            elif s3("PUT", f"/{v}/up/page", b"<p>", {"content-type": "text/html"})[0] != 403:
                bad.append("a Content-Type outside the bucket's upload limits was not refused")
            ctx.req("PATCH", f"/v1/volumes/{v}/s3-config", {"upload": None})
            code, sc, _ = ctx.req("POST", "/v1/volumes/s3-credentials", {"volume": v, "prefix": "users/1/", "access": "read-write", "ttl_seconds": 600})
            if code != 200 or not isinstance(sc, dict) or not str(sc.get("access_key_id", "")).startswith("PTV1"):
                bad.append(f"a scoped s3-credentials -> {code} {str(sc)[:120]}")
            else:
                scoped = _signer(ctx, sc["access_key_id"], sc["secret_access_key"])
                if scoped("PUT", f"/{v}/users/1/a", b"mine")[0] != 200:
                    bad.append("a scoped credential could not write under its prefix")
                code, body, _ = scoped("GET", f"/{v}/att/9f8e7d")
                if code != 403 or _code(body) != "AccessDenied":
                    bad.append(f"a scoped credential outside its prefix -> {code} {_code(body)}, want 403 AccessDenied")
        finally:
            vols.cleanup()
    if bad:
        raise Fail("; ".join(bad))


def _multipart_starts(s3, v):
    """20 uploads opened and left open, then one more completed: every id is new, ListMultipartUploads names
    each key, the completed one reads back and the rest are aborted. Returns what is wrong."""
    bad, ids = [], {}
    for i in range(21):
        code, body, _ = s3("POST", f"/{v}/up/{i:02d}?uploads")
        m = re.search(rb"<UploadId>([^<]+)</UploadId>", body)
        if code != 200 or not m:
            raise Fail(f"CreateMultipartUpload {i} -> {code} {_code(body)}")
        ids[f"up/{i:02d}"] = m.group(1).decode()
    if len(set(ids.values())) != len(ids):
        bad.append("two uploads were given one id")
    open_now = lambda: sorted(k.decode() for k in re.findall(rb"<Upload><Key>([^<]*)</Key>", s3("GET", f"/{v}?uploads")[1]))
    if open_now() != sorted(ids):
        bad.append(f"ListMultipartUploads names {len(open_now())} uploads, want {len(ids)}")
    uid, data = ids["up/20"], os.urandom(54321)
    etag = s3("PUT", f"/{v}/up/20?partNumber=1&uploadId={uid}", data)[2].get("etag")
    done = f"<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>{etag}</ETag></Part></CompleteMultipartUpload>"
    code, body, _ = s3("POST", f"/{v}/up/20?uploadId={uid}", done.encode())
    if code != 200 or _code(body) or s3("GET", f"/{v}/up/20")[1] != data:
        bad.append(f"CompleteMultipartUpload beside 20 open ones -> {code} {_code(body)}, or it does not read back")
    for k, i in ids.items():
        if k != "up/20" and s3("DELETE", f"/{v}/{k}?uploadId={i}")[0] != 204:
            bad.append(f"AbortMultipartUpload {k} failed")
    if open_now():
        bad.append(f"{len(open_now())} uploads left after every one ended")
    return bad


@check("volume.s3.multipart_starts", "volume", kind="correctness", needs=("fleet",))
def s3_multipart_starts(ctx):
    """Starting a multipart upload while many are open on the volume: each is its own, all are listed, and one
    completes to its bytes. The open ones are counted on every start."""
    code, cred, _ = ctx.req("POST", "/v1/volumes/s3-credentials", {})
    if code == 404 and ctx.req("GET", "/v1/volumes?limit=1")[0] == 404:
        raise Skip(f"volumes are not enabled for this org on {ctx.t.name}")
    if code == 400:
        raise Skip("the eval credential is not an API key; S3 credentials are made from one")
    if code != 200 or not isinstance(cred, dict) or not cred.get("secret_access_key"):
        raise Fail(f"s3-credentials -> {code}: {str(cred)[:160]}")
    s3 = _signer(ctx, cred["access_key_id"], cred["secret_access_key"])
    with _VOL:
        vols = Vols(ctx)
        try:
            v, _ = vols.make("s3ms", type=None)
            bad = _multipart_starts(s3, v)
        finally:
            vols.cleanup()
    if bad:
        raise Fail("; ".join(bad))


@check("volume.s3.read_only_keys", "volume", kind="correctness", needs=("fleet",))
def s3_read_only_keys(ctx):
    """A device credential with read_only_keys: it writes its own folder, reads the account policy
    outside that folder and its own policy inside it, changes neither, and does not reach a sibling.
    Before: read_only_keys was ignored, so the account policy was unreadable and the device could
    replace its own policy."""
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
            v, _ = vols.make("s3ro", type=None)
            shared, own = "acct/policy.json", "acct/d1/policy.json"
            for key in (shared, own, "acct/d2/secret"):
                if s3("PUT", f"/{v}/{key}", key.encode())[0] != 200:
                    raise Fail(f"setup PutObject {key} failed")
            code, sc, _ = ctx.req("POST", "/v1/volumes/s3-credentials", {
                "volume": v, "prefix": "acct/d1/", "access": "read-write", "ttl_seconds": 600, "read_only_keys": [shared, own]})
            if code != 200 or not isinstance(sc, dict) or not str(sc.get("access_key_id", "")).startswith("PTV2"):
                raise Fail(f"s3-credentials with read_only_keys -> {code} {str(sc.get('access_key_id') if isinstance(sc, dict) else sc)[:4]}, want a PTV2 credential")
            device = _signer(ctx, sc["access_key_id"], sc["secret_access_key"])
            for key in (shared, own):
                code, body, _ = device("GET", f"/{v}/{key}")
                if code != 200 or body != key.encode():
                    bad.append(f"GET {key} -> {code}, want its bytes")
                for method in ("PUT", "DELETE"):
                    code, body, _ = device(method, f"/{v}/{key}", b"replaced" if method == "PUT" else b"")
                    if code != 403:
                        bad.append(f"{method} {key} -> {code}, want 403")
                if s3("GET", f"/{v}/{key}")[1] != key.encode():
                    bad.append(f"{key} changed")
            if device("PUT", f"/{v}/acct/d1/frame", b"mine")[0] != 200:
                bad.append("the device could not write its own folder")
            if device("GET", f"/{v}/acct/d2/secret")[0] != 403:
                bad.append("the device reached a sibling's folder")
        finally:
            vols.cleanup()
    if bad:
        raise Fail("; ".join(bad))


def _record_of_version(s3, v):
    """One key written 25 times, each with its own type, metadata and bytes, read all the while. A read that
    carries metadata carries that of its own bytes, and once a write has answered, the next HEAD has it.
    Returns what is wrong."""
    from concurrent.futures import ThreadPoolExecutor

    types, bad, stop = ("image/png", "text/csv", "application/pdf"), [], []

    def read():
        n = 0
        while not stop:
            code, body, h = s3("GET", f"/{v}/k")
            n += 1
            i, m = body.decode(errors="replace"), h.get("x-amz-meta-i")
            if code != 200 or (m is not None and (m != i or h.get("content-type") != types[int(i) % 3])):
                bad.append(f"GetObject -> {code} bytes of write {i[:20]}, metadata of {m}, {h.get('content-type')}")
        return n

    put = lambda i: s3("PUT", f"/{v}/k", str(i).encode(), {"content-type": types[i % 3], "x-amz-meta-i": str(i)})[0]
    if put(0) != 200:
        raise Fail("PutObject failed")
    with ThreadPoolExecutor(3) as ex:
        readers = [ex.submit(read) for _ in range(3)]
        try:
            for i in range(1, 26):
                code = put(i)
                h = s3("HEAD", f"/{v}/k")[2]
                if code != 200 or (h.get("x-amz-meta-i"), h.get("content-type")) != (str(i), types[i % 3]):
                    bad.append(f"after write {i} ({code}) HeadObject has metadata of {h.get('x-amz-meta-i')}, {h.get('content-type')}")
        finally:
            stop.append(1)
    if not all(r.result() for r in readers):
        bad.append("no read ran beside the writes")
    return bad[:5]


@check("volume.s3.record_of_version", "volume", kind="correctness", needs=("fleet",))
def s3_record_of_version(ctx):
    """HeadObject and GetObject answer the Content-Type and metadata of the version they give, while the key is
    written again and again. The file and its record are read at once, so a mismatch is the thing to catch."""
    code, cred, _ = ctx.req("POST", "/v1/volumes/s3-credentials", {})
    if code == 404 and ctx.req("GET", "/v1/volumes?limit=1")[0] == 404:
        raise Skip(f"volumes are not enabled for this org on {ctx.t.name}")
    if code == 400:
        raise Skip("the eval credential is not an API key; S3 credentials are made from one")
    if code != 200 or not isinstance(cred, dict) or not cred.get("secret_access_key"):
        raise Fail(f"s3-credentials -> {code}: {str(cred)[:160]}")
    s3 = _signer(ctx, cred["access_key_id"], cred["secret_access_key"])
    with _VOL:
        vols = Vols(ctx)
        try:
            v, _ = vols.make("s3rv", type=None)
            bad = _record_of_version(s3, v)
        finally:
            vols.cleanup()
    if bad:
        raise Fail("; ".join(bad))


@check("volume.s3.public_read", "volume", kind="correctness", needs=("fleet",))
def s3_public_read(ctx):
    """A volume marked public_read (PATCH /v1/volumes/:v/s3-config) answers an unsigned GET and HEAD
    of an object at /v1/s3/<volume id>/<key>: the bytes, a Range, a 304 on its ETag, and
    Cache-Control public, and CORS headers only on matching origins. Unsigned listing, writes, and the volume by name stay 403; a private
    volume's object is the same 403 as a missing volume's; unmarked, the object is 403 again.
    Before: every unsigned request was 403 AccessDenied."""
    code, cred, _ = ctx.req("POST", "/v1/volumes/s3-credentials", {})
    if code == 404 and ctx.req("GET", "/v1/volumes?limit=1")[0] == 404:
        raise Skip(f"volumes are not enabled for this org on {ctx.t.name}")
    if code == 400:
        raise Skip("the eval credential is not an API key; S3 credentials are made from one")
    if code != 200 or not isinstance(cred, dict) or not cred.get("secret_access_key"):
        raise Fail(f"s3-credentials -> {code}: {str(cred)[:160]}")
    s3 = _signer(ctx, cred["access_key_id"], cred["secret_access_key"])

    def anon(method, path, headers=None, data=None):
        return rq(ctx, method, f"{ctx.t.api}/v1/s3{path}", data=data, headers=headers, absolute=True)

    bad = []
    with _VOL:
        vols = Vols(ctx)
        try:
            v, made = vols.make("s3pub", type=None)
            vid = made.get("id")
            if not vid:
                raise Fail(f"the created volume has no id: {str(made)[:160]}")
            data = os.urandom(2_000)
            if s3("PUT", f"/{v}/img/a.png", data, {"content-type": "image/png"})[0] != 200:
                raise Fail("PutObject failed")
            private = anon("GET", f"/{vid}/img/a.png")
            missing = anon("GET", "/vol_00000000000000000000000000/img/a.png")
            if (private[0], _code(private[1])) != (403, "AccessDenied") or (missing[0], _code(missing[1])) != (403, "AccessDenied"):
                bad.append(f"private {private[0]} {_code(private[1])}, missing volume {missing[0]} {_code(missing[1])}: want both 403 AccessDenied")
            origin = "https://giga.example"
            cors = [{"allowed_origins": [origin], "allowed_methods": ["GET", "HEAD"]}]
            code, body, _ = ctx.req("PATCH", f"/v1/volumes/{v}/s3-config", {"public_read": True, "cors": cors})
            if code != 200 or not isinstance(body, dict) or body.get("public_read") is not True:
                raise Fail(f"PATCH s3-config public_read -> {code}: {str(body)[:160]}")
            code, body, h = anon("GET", f"/{vid}/img/a.png?v=1", {"Origin": origin})
            if code != 200 or body != data or h.get("content-type") != "image/png" or "public" not in (h.get("cache-control") or ""):
                bad.append(f"unsigned GET -> {code} {len(body)} bytes type={h.get('content-type')} cache={h.get('cache-control')}")
            code, body, h2 = anon("GET", f"/{vid}/img/a.png", {"Range": "bytes=100-199"})
            if code != 206 or body != data[100:200]:
                bad.append(f"unsigned ranged GET -> {code} {len(body)} bytes {h2.get('content-range')}")
            code, _, h3 = anon("HEAD", f"/{vid}/img/a.png", {"Origin": origin})
            for method, headers in (("GET", h), ("HEAD", h3)):
                if headers.get("access-control-allow-origin") != origin:
                    bad.append(f"unsigned {method} missing the configured CORS origin")
            code_other, _, other = anon("GET", f"/{vid}/img/a.png", {"Origin": "https://other.example"})
            if code_other != 200 or "access-control-allow-origin" in other:
                bad.append("an unmatched origin must get the public object without a CORS grant")
            if code != 200 or h3.get("content-length") != str(len(data)):
                bad.append(f"unsigned HEAD -> {code} length={h3.get('content-length')}")
            if h.get("etag") and anon("GET", f"/{vid}/img/a.png", {"If-None-Match": h["etag"]})[0] != 304:
                bad.append("unsigned GET with If-None-Match on its ETag did not answer 304")
            for m, p, d in (("GET", f"/{vid}?list-type=2", None), ("PUT", f"/{vid}/img/b.png", b"x"),
                            ("DELETE", f"/{vid}/img/a.png", None), ("GET", f"/{v}/img/a.png", None)):
                code = anon(m, p, data=d)[0]
                if code != 403:
                    bad.append(f"unsigned {m} {p.replace(vid, '<id>')} -> {code}, want 403")
            ctx.req("PATCH", f"/v1/volumes/{v}/s3-config", {"public_read": False})
            if anon("GET", f"/{vid}/img/a.png")[0] != 403:
                bad.append("the object still answers unsigned after public_read was unset")
        finally:
            vols.cleanup()
    if bad:
        raise Fail("; ".join(bad))


@check("volume.s3.alert_counters", "volume", kind="correctness")
def s3_alert_counters(ctx):
    """The volume S3 API counts what it answers for alerting (alert-cron's vol_s3_5xx_rate and
    vol_s3_latency_p95 read the same counts from region_state): 12 unsigned GETs of a missing
    volume's object each answer 403 AccessDenied, and the CP's platinum_vol_s3_answers_total rises
    by at least 12 (platinum_vol_s3_errors_total counts only 5xx). Needs the admin
    /metrics of the target (the bench CP's own token, or meta.admin_key_file). Before: no counter."""
    from checks_load_cp import admin_token, metrics

    if not admin_token(ctx):
        raise Skip(f"no admin token for {ctx.t.name}: /metrics is admin-only")
    m0 = metrics(ctx)
    if "platinum_vol_s3_answers_total" not in m0:
        raise Fail("/metrics has no platinum_vol_s3_answers_total: the S3 front does not count its answers")
    n = 12
    for i in range(n):
        code, body, _ = rq(ctx, "GET", f"{ctx.t.api}/v1/s3/vol_00000000000000000000000000/alert-{i}", absolute=True)
        if (code, _code(body)) != (403, "AccessDenied"):
            raise Fail(f"unsigned GET of a missing volume -> {code} {_code(body)}, want 403 AccessDenied")
    # Several CP processes may answer /metrics (blue-green): read until this one shows the requests.
    seen = []
    for _ in range(6):
        m1 = metrics(ctx)
        a = m1.get("platinum_vol_s3_answers_total", 0) - m0["platinum_vol_s3_answers_total"]
        e = m1.get("platinum_vol_s3_errors_total", 0) - m0.get("platinum_vol_s3_errors_total", 0)
        seen.append((a, e))
        if a >= n:
            ctx.metric("vol_s3_answers_counted", a)
            return
    raise Fail(f"platinum_vol_s3_answers_total rose by {[s[0] for s in seen]} after {n} S3 answers, want >= {n}")

@check("volume.s3.archive_boundary", "volume", kind="correctness", cost="light")
def archive_boundary(ctx):
    """An unbound bucket has no archive access. Historical bulk deletes fail before touching files."""
    code, cred, _ = ctx.req("POST", "/v1/volumes/s3-credentials", {})
    if code in (400, 404):
        raise Skip("S3 credentials unavailable for the eval key")
    if code != 200 or not isinstance(cred, dict) or not cred.get("secret_access_key"):
        raise Fail(f"s3-credentials -> {code}")
    bucket = "/unbound-" + os.urandom(12).hex()
    keys = (cred["access_key_id"], cred["secret_access_key"])
    archive = _signer(ctx, *keys, root="/v1/s3-archive")
    status, xml, _ = archive("GET", bucket + "?object-lock")
    if status != 403 or _code(xml) != "AccessDenied":
        raise Fail(f"unbound archive -> {status} {_code(xml)}")
    historical = b"<Delete><Object><Key>live</Key><VersionId>past</VersionId></Object></Delete>"
    status, xml, _ = _signer(ctx, *keys)("POST", bucket + "?delete", historical)
    if status != 400 or _code(xml) != "InvalidArgument":
        raise Fail(f"historical DeleteObjects -> {status} {_code(xml)}")


@check("volume.s3.mapped_keys", "volume", kind="correctness", cost="light", needs=("fleet",))
def s3_mapped_keys(ctx):
    """Opt a volume into exceptional S3 names and page through the original keys."""
    code, cred, _ = ctx.req("POST", "/v1/volumes/s3-credentials", {})
    if code == 400:
        raise Skip("S3 needs an API key")
    if code != 200 or not isinstance(cred, dict) or not cred.get("secret_access_key"):
        raise Fail(f"s3-credentials -> {code}")
    s3 = _signer(ctx, cred["access_key_id"], cred["secret_access_key"])
    with _VOL:
        vols = Vols(ctx)
        try:
            name, _ = vols.make("mapped", type=None)
            _mapped_roundtrip(ctx, name, s3)
        finally:
            vols.cleanup()


def _mapped_roundtrip(ctx, name, s3):
    folder = "images/"
    long = folder + "p" * 253 + ".jpg"
    child = folder + "z.txt"
    status, _, _ = ctx.req("PATCH", f"/v1/volumes/{name}/s3-config", {"mapped_keys": [folder, long]})
    if status != 200:
        raise Fail(f"map object keys -> {status}")
    objects = {folder: b"png", long: b"jpeg", child: b"child"}
    for key, payload in objects.items():
        path = f"/{name}/{key}"
        if s3("PUT", path, payload)[0] != 200 or s3("GET", path)[:2] != (200, payload):
            raise Fail("mapped S3 object did not round trip")
    query = f"/{name}?list-type=2&max-keys=1"
    token = ""
    for key in objects:
        status, body, _ = s3("GET", query + token)
        if status != 200 or re.findall(rb"<Key>([^<]*)</Key>", body) != [key.encode()]:
            raise Fail("expected one original S3 key in byte order per page")
        match = re.search(rb"<NextContinuationToken>([^<]+)</NextContinuationToken>", body)
        token = "&continuation-token=" + match[1].decode() if match else ""
    if token or s3("DELETE", f"/{name}/{folder}")[0] != 204:
        raise Fail("unexpected extra page or failed mapped object delete")
    if s3("GET", f"/{name}/{folder}")[0] != 404 or s3("GET", f"/{name}/{child}")[:2] != (200, objects[child]):
        raise Fail("mapped delete did not preserve exactly the child")
