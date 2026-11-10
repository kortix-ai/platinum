---
icon: Hammer
title: Building templates
description: Register the default template for every organization, and build your own from container images.
---

A template is the frozen image a sandbox boots from. On your own install, register the default template once, then build any others from container images.

## Know the default

A create with no template, or with `pt-base`, uses the template named `pt-base` (`PT_DEFAULT_TEMPLATE`). Until one exists, each organization builds `PT_DEFAULT_IMAGE` on its first such create. Compose sets that image to `python:3.12-slim`. The auto-built template shows in `pt template list` as `inline-<hash>`, and `-t pt-base` always resolves to it. Set `PT_DEFAULT_IMAGE` in `.env` for a different one.

## Register pt-base for everyone

A template with `"global": true` is visible to every organization. Only platform admins and the `ADMIN_TOKEN` can create one.

```bash
curl -s -X POST https://api.example.com/v1/templates/from-image \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"name":"pt-base","image":"python:3.12-slim","global":true}'
```

A host pulls the image and builds the root filesystem. Poll `GET /v1/templates/<id>` until `state` is `ready`. A failed build ends in `failed`.

Anyone else asking for `global` gets `403 global_template_forbidden`.

## Build your own

An API key builds a template for its own organization.

```bash
curl -s -X POST https://api.example.com/v1/templates/from-image \
  -H "Authorization: Bearer $PT_TOKEN" -H 'content-type: application/json' \
  -d '{"name":"py313","image":"python:3.13-slim","default_cpu":2,"default_ram_mb":1024}'
```

To build from the SDKs, the CLI or a spec, see [Templates](../templates.md) and [Declarative builder](../declarative-builder.md).

## Follow the image rules

- Pin the tag. `latest`, `lts`, `stable`, `main`, `master`, `edge` and `rolling` return `400 floating_tag_rejected`. A version or an `@sha256:` digest works.
- A name with no registry resolves to Docker Hub.
- Without [object storage](object-storage.md), a template exists only on the host that built it, and all its sandboxes land there.

## Build from a Dockerfile

A Dockerfile build uploads the build context straight to the object store through a presigned URL, then registers the template. Make the context a `.tar.gz` with the Dockerfile at its root.

```bash
tar -czf context.tar.gz -C ./myapp .

# 1. Ask for an upload URL.
PRESIGN=$(curl -fsS -X POST https://api.example.com/v1/templates/from-build/presign \
  -H "Authorization: Bearer $PT_TOKEN" -H 'content-type: application/json' -d '{}')
KEY=$(printf '%s' "$PRESIGN" | jq -r .context_s3_key)
URL=$(printf '%s' "$PRESIGN" | jq -r .upload_url)

# 2. Upload the context.
curl -fsS -T context.tar.gz "$URL"

# 3. Register the template and start the build.
curl -fsS -X POST https://api.example.com/v1/templates/from-build \
  -H "Authorization: Bearer $PT_TOKEN" -H 'content-type: application/json' \
  -d "$(jq -n --arg key "$KEY" '{name: "myapp", context_s3_key: $key}')"
```

`POST /v1/templates/from-build/presign` takes `{}` or `{"region": "eu-west"}` and answers `{"context_s3_key": "build-contexts/<id>.tar.gz", "upload_url": "<presigned PUT>"}`. The URL is valid for one hour. With no object store it answers `503` with `code: "unavailable"`.

`POST /v1/templates/from-build` answers `202` with `{"id": "tpl_…", "name": "myapp", "state": "building", "message": "…"}`. Poll `GET /v1/templates/<id>` until `state` is `ready` or `failed`, and read `buildLogs` from the same response.

| Field | Required | Default |
|---|---|---|
| `name` | yes | Lowercase, digits, `.`, `_`, `-` |
| `context_s3_key` | yes | The key from `presign` |
| `dockerfile` | no | `Dockerfile`, relative to the context root |
| `size_mb` | no | `8192` |
| `default_cpu`, `default_ram_mb`, `default_disk_gb` | no | As in [Size it](#size-it) |
| `entrypoint`, `region` | no | None |

The upload goes from your machine straight to the object store, so that machine must reach the endpoint in `upload_url`. The URL is signed for `PT_S3_ENDPOINT`, which on the bundled store is a plain-HTTP private address (`:9000`). To build from any other network, or when `:9000` is firewalled, give the store a public name first:

1. Point a DNS name such as `s3.example.com` at the control plane and set both lines in `infra/compose/.env`:

   ```bash
   PT_S3_PUBLIC_DOMAIN=s3.example.com
   PT_S3_PUBLIC_ENDPOINT=https://s3.example.com
   ```

2. Uncomment the public endpoint block at the end of `infra/compose/Caddyfile`:

   ```
   {$PT_S3_PUBLIC_DOMAIN} {
   	import security_headers
   	reverse_proxy s3:9000
   }
   ```

3. Recreate the two services that read it:

   ```bash
   # in platinum/infra/compose
   docker compose --profile s3 up -d --force-recreate server caddy
   ```

See [Let clients upload build contexts](object-storage.md#let-clients-upload-build-contexts).

## Size it

The template sets defaults. A create can override CPU, RAM and disk.

| Field | Range | Default |
|---|---|---|
| `default_cpu` | 1–16 | 1 |
| `default_ram_mb` | 128–32768 | 512 |
| `default_disk_gb` | 1–100 | 2 |
| `size_mb` | 128–512000 | 1024 |

`size_mb` is the starting root filesystem size. RAM usually decides how many sandboxes fit on a host: see [Hardware](hardware.md#plan-capacity).
