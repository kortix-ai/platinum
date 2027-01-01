---
icon: Vault
title: Use a volume as an S3 bucket
sidebarTitle: S3 API
description: Read and write a volume's files with the AWS CLI, an S3 SDK or any other S3 client.
---

Every volume is also an S3 bucket. The bucket's name is the volume's name, and an object's key is the file's path. Use the AWS CLI, boto3 or any other S3 client. An object you put over S3 is a file in every sandbox that mounts the volume.

To copy a bucket you already have into a volume, see [Bring your own bucket](volumes-buckets.md).

## Get credentials

Get the S3 credentials of your API key. The answer also has the endpoint.

```ts
const cred = await client.volumes.s3Credentials();
// { access_key_id, secret_access_key, endpoint: "https://api.platinum.dev/v1/s3", region: "auto" }
```
```python
cred = client.volumes.s3_credentials()
# {"access_key_id": …, "secret_access_key": …, "endpoint": "https://api.platinum.dev/v1/s3", "region": "auto"}
```
```bash
pt vol s3 credentials
```
```curl
curl -X POST "$PT_API_URL/v1/volumes/s3-credentials" -H "Authorization: Bearer $PT_TOKEN"
# {"access_key_id": "…", "secret_access_key": "…", "endpoint": "https://api.platinum.dev/v1/s3", "region": "auto"}
```

The credentials act as that API key, with its scopes, and are the same each time you ask. A read-only key gives read-only credentials. Revoke the key and they stop working.

## Connect an S3 client

Point the client at the endpoint and use path-style addresses.

### AWS CLI

```bash
export AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=… AWS_REGION=auto
export S3_ENDPOINT=https://api.platinum.dev/v1/s3
aws s3 cp model.bin s3://models/weights/model.bin --endpoint-url "$S3_ENDPOINT"
aws s3 ls s3://models/ --recursive --endpoint-url "$S3_ENDPOINT"
aws s3 sync ./dataset s3://models/dataset --endpoint-url "$S3_ENDPOINT"
```

### boto3

```python
import boto3
from botocore.config import Config

cred = client.volumes.s3_credentials()
s3 = boto3.client(
    "s3", endpoint_url=cred["endpoint"], region_name=cred["region"],
    aws_access_key_id=cred["access_key_id"], aws_secret_access_key=cred["secret_access_key"],
    config=Config(signature_version="s3v4", s3={"addressing_style": "path"}),
)
s3.upload_file("model.bin", "models", "weights/model.bin")
print(s3.get_object(Bucket="models", Key="weights/model.bin")["ContentLength"])
```

### AWS SDK for JavaScript

```ts
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

const cred = await client.volumes.s3Credentials();
const s3 = new S3Client({
  endpoint: cred.endpoint, region: cred.region, forcePathStyle: true,
  credentials: { accessKeyId: cred.access_key_id, secretAccessKey: cred.secret_access_key },
});
await s3.send(new PutObjectCommand({ Bucket: "models", Key: "config.json", Body: "{}", ContentType: "application/json" }));
const obj = await s3.send(new GetObjectCommand({ Bucket: "models", Key: "config.json" }));
console.log(await obj.Body!.transformToString()); // {}
```

## Limit credentials to one volume

Name a `volume` to get credentials for that volume only. Use them for a job or a browser that should reach one place and nothing else.

```ts
const cred = await client.volumes.s3Credentials({
  volume: "models", prefix: "runs/42/", access: "read-write", ttlSeconds: 900,
});
```
```python
cred = client.volumes.s3_credentials(
    volume="models", prefix="runs/42/", access="read-write", ttl_seconds=900)
```
```bash
pt vol s3 credentials models --prefix runs/42/ --write --ttl 900
```
```curl
curl -X POST "$PT_API_URL/v1/volumes/s3-credentials" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"volume": "models", "prefix": "runs/42/", "access": "read-write", "ttl_seconds": 900}'
```

| Field | Default | Meaning |
| --- | --- | --- |
| `volume` | | The volume's name or id |
| `prefix` | The whole volume | Only keys that start with it |
| `access` | `read` | `read` or `read-write` |
| `ttl_seconds` | `3600` | When they expire: 60 to 604,800 (7 days) |
| `max_object_bytes` | No limit | The largest object they may write |
| `content_types` | Any | The types they may write, such as `["image/*"]` |
| `read_only_keys` | None | Exact keys they may read and never change, inside `prefix` or outside it. API only. |

They stop working when they expire, when you revoke the API key, or when you delete the volume. They cannot create or delete a bucket, or change its settings.

Their access key id starts with `PTV1`, or with `PTV2` when you set `read_only_keys`. Accept both if you check the id.

## Share a link to one object

Presign a URL to let someone read or write one object without credentials. A URL lasts up to 7 days.

```ts
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

const getUrl = await getSignedUrl(s3, new GetObjectCommand({ Bucket: "models", Key: "config.json" }), { expiresIn: 3600 });
const putUrl = await getSignedUrl(s3, new PutObjectCommand({ Bucket: "models", Key: "upload.png" }), { expiresIn: 900 });
```
```python
get_url = s3.generate_presigned_url("get_object", Params={"Bucket": "models", "Key": "config.json"}, ExpiresIn=3600)
put_url = s3.generate_presigned_url("put_object", Params={"Bucket": "models", "Key": "upload.png"}, ExpiresIn=900)
```
```bash
aws s3 presign s3://models/config.json --expires-in 3600 --endpoint-url "$S3_ENDPOINT"
```

A URL signed with limited credentials keeps their limits, and stops working when they expire.

## Set CORS, lifecycle and upload rules

Set how the volume behaves as a bucket. This replaces all of its S3 settings.

```ts
await client.volumes.setS3Config("models", {
  cors: [{ allowed_origins: ["https://app.example.com"], allowed_methods: ["GET", "PUT"], allowed_headers: ["*"] }],
  lifecycle: [{ prefix: "tmp/", expiration_days: 7 }],
  upload: { max_object_bytes: 10_000_000, content_types: ["image/*"] },
});
```
```python
client.volumes.set_s3_config("models", {
    "cors": [{"allowed_origins": ["https://app.example.com"], "allowed_methods": ["GET", "PUT"], "allowed_headers": ["*"]}],
    "lifecycle": [{"prefix": "tmp/", "expiration_days": 7}],
    "upload": {"max_object_bytes": 10_000_000, "content_types": ["image/*"]},
})
```
```bash
pt vol s3 config models --set s3.json    # the same JSON, in a file
pt vol s3 config models                  # show it
pt vol s3 config models --clear          # remove it
```
```curl
curl -X PATCH "$PT_API_URL/v1/volumes/models" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"s3_config": {
    "cors": [{"allowed_origins": ["https://app.example.com"], "allowed_methods": ["GET", "PUT"], "allowed_headers": ["*"]}],
    "lifecycle": [{"prefix": "tmp/", "expiration_days": 7}],
    "upload": {"max_object_bytes": 10000000, "content_types": ["image/*"]}}}'
```

`s3_config` changes only the sections it names and keeps the others. `null` removes a section. The SDKs' `setS3Config` and `set_s3_config` replace every section. The S3 calls for bucket CORS and lifecycle work too.

| Section | What it does |
| --- | --- |
| `cors` | Lets pages on these origins use presigned URLs. A rule also takes `expose_headers` and `max_age_seconds`. |
| `lifecycle` | Deletes objects under `prefix` after `expiration_days`, and drops unfinished uploads after `abort_incomplete_multipart_upload_days`. |
| `upload` | Refuses objects over `max_object_bytes`, or of a type not in `content_types`. |
| `public_read` | Lets anyone read objects by URL. See below. |

- **Web pages need a presigned URL.** A page cannot call the bucket with credentials directly.
- **Lifecycle deletes only what S3 wrote.** A file that a mount, the files API or a bucket import wrote stays, and so does an object that changed outside S3 since. Rules run about every 10 minutes.
- **Upload rules apply to S3 only.** Mounts and the files API are not checked.

## Make objects public

Set `public_read` to let anyone read the volume's objects without credentials.

> **Warning:** Every file in the volume becomes readable by anyone who has the volume's id and the file's path.

```ts
// setS3Config replaces every section. To change only public_read, use PATCH (cURL tab).
```
```python
# set_s3_config replaces every section. To change only public_read, use PATCH (cURL tab).
```
```bash
pt api PATCH /v1/volumes/assets -d '{"s3_config": {"public_read": true}}'
```
```curl
curl -X PATCH "$PT_API_URL/v1/volumes/assets" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"s3_config": {"public_read": true}}'
```

Anyone can then read an object by its URL:

```bash
curl "https://api.platinum.dev/v1/s3/vol_…/logo.png"
```

- The URL names the volume by its id, not its name. Listing and writing still need credentials.
- Public reads are cached for 5 minutes, unless the object has its own `Cache-Control`. After you turn `public_read` off, a cached copy can stay readable that long.
- HTML, SVG and other types a browser would run are sent as downloads. You cannot host a website from a volume.

## Supported operations

| Area | Works |
| --- | --- |
| Buckets | List, create, head, delete. Creating a bucket creates a volume. Only a volume with no files can be deleted. |
| Objects | Get, put, head, delete, delete many, copy, list (v1 and v2) |
| Reads | Ranges, conditional requests and the `response-*` overrides |
| Conditional writes | `If-Match`, and `If-None-Match: *` to write only a new key |
| Large files | Multipart uploads, with copied parts |
| Metadata | `Content-Type`, `Cache-Control`, `Content-Disposition`, `Content-Encoding`, `Content-Language`, `Expires` and `x-amz-meta-*` |
| Checksums | CRC32, CRC32C, SHA-1 and SHA-256 |

These do not work:

- Object versions. Use [volume history](volumes-history.md) to read or restore an older one.
- ACLs, bucket policies, tags and Object Lock
- Browser form uploads (presigned `POST`). Use a presigned `PUT`.
- Virtual-host addresses (`models.s3.example.com`)
- A list `delimiter` other than `/`
- Lifecycle rules with dates, transitions, or tag and size filters

An `ETag` names a version of the file. It is not an MD5, and lists leave it out. Metadata lasts until the file changes outside S3.

## Limits

| Limit | Value |
| --- | --- |
| One object | The volume's size |
| One `PutObject` to a Disk | 64 MiB. Use a multipart upload for more. |
| One `PutObject` to a Drive | The volume's size |
| One uploaded part | 128 MiB |
| One `CopyObject`, or one copied part | 5 GiB |
| Parts in one upload | 10,000 |
| Unfinished uploads per volume | 100. Each is dropped after 24 hours. |
| Key | 4,096 bytes, and 255 bytes between slashes. No empty, `.` or `..` parts. |
| User metadata on one object | 2 KiB |
| Keys in one `DeleteObjects` | 1,000 |
| CORS rules, lifecycle rules | 100 each |
| `expiration_days` | 1 to 36,500 |

### Errors

| S3 code | Status | Meaning |
| --- | --- | --- |
| `AccessDenied` | 403 | The key or the credentials do not allow it, the organization has no credits, or an upload rule refused the type. |
| `SignatureDoesNotMatch` | 403 | The secret is wrong, or the API key is revoked. |
| `ExpiredToken` | 403 | The limited credentials expired. Get new ones. |
| `QuotaExceeded` | 403 | The volume or the organization is full. |
| `NoSuchBucket` | 404 | No volume has that name in this organization. |
| `NoSuchKey` | 404 | No file at that path. |
| `NoSuchUpload` | 404 | The multipart upload was completed, aborted or expired. |
| `InvalidArgument` | 400 | The key is not a valid file path, or a parameter is wrong. |
| `EntityTooLarge` | 400 | The object is over a limit above, or over `max_object_bytes`. |
| `TooManyBuckets` | 400 | The organization is at its volume limit. |
| `BucketAlreadyOwnedByYou` | 409 | A volume with that name exists. |
| `BucketNotEmpty` | 409 | Delete the files first. |
| `OperationAborted` | 409 | The volume is mounted. Detach it before you delete the bucket. |
| `PreconditionFailed` | 412 | The object changed, or the key exists. |
| `NotImplemented` | 501 | The call is not supported. |
| `SlowDown` | 503 | Too many requests. Retry with backoff. |

## See also

- [Volume files](volumes-files.md): read and write single files with the SDKs and the CLI
- [Bring your own bucket](volumes-buckets.md): copy a bucket into a volume and back
- [Mount a volume on your machine](volumes-mount.md): a volume as a folder on Linux or macOS
