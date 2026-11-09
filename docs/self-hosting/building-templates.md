---
icon: Hammer
title: Building templates
description: Register the default template for every organization, and build your own from container images.
---

A template is the frozen image a sandbox boots from. On your own install, register the default template once, then build any others from container images.

## Know the default

A create with no template, or with `pt-base`, uses the template named `pt-base` (`PT_DEFAULT_TEMPLATE`). Until one exists, each organization builds `PT_DEFAULT_IMAGE` on its first such create. Compose sets that image to `alpine:3.20`.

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

A Dockerfile build uploads the local build context straight to the object store, through a presigned URL. The machine that uploads must reach that endpoint. The bundled store is plain HTTP on a private address, so for a client on another network set `PT_S3_PUBLIC_ENDPOINT` to a public HTTPS name. See [Let clients upload build contexts](object-storage.md#let-clients-upload-build-contexts).

## Size it

The template sets defaults. A create can override CPU, RAM and disk.

| Field | Range | Default |
|---|---|---|
| `default_cpu` | 1–16 | 1 |
| `default_ram_mb` | 128–32768 | 512 |
| `default_disk_gb` | 1–100 | 2 |
| `size_mb` | 128–512000 | 1024 |

`size_mb` is the starting root filesystem size. RAM usually decides how many sandboxes fit on a host: see [Hardware](hardware.md#plan-capacity).
