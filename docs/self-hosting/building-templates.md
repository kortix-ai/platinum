---
icon: Toolbox
title: Building templates
description: Register one default template for every organization on your install.
---

A template is the image a sandbox boots from. On your own install, register one default template for every organization, so that no organization has to build its own.

## Know the default

A create with no template, or with `pt-base`, uses the template named `pt-base`. Set `PT_DEFAULT_TEMPLATE` in `.env` to use another name.

Until that template exists, each organization builds `PT_DEFAULT_IMAGE` on its first such create. Compose sets that image to `python:3.12-slim`, with 1 vCPU, 512 MB of RAM and a 2 GB disk. The build takes a few minutes, and later creates in that organization start from it.

## Register pt-base for everyone

Create a template with `"global": true` to make it visible to every organization. Only the `ADMIN_TOKEN` and platform admins can create one.

```bash
# on the control plane, in /opt/platinum-control-plane/infra/compose
ADMIN_TOKEN=$(sudo grep '^ADMIN_TOKEN=' .env | cut -d= -f2)
curl -s -X POST https://api.example.com/v1/templates/from-image \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"name":"pt-base","image":"python:3.12-slim","global":true}'
```

A host pulls the image and builds the template.

| Field | Default | Range |
|---|---|---|
| `default_cpu` | 1 | 1 to 16 |
| `default_ram_mb` | 512 | 128 to 32768 |
| `default_disk_gb` | 2 | 1 to 100 |
| `size_mb` | 1024 | 128 to 512000 |

Pin the image tag. A floating tag such as `latest`, or no tag, answers `400 floating_tag_rejected`. Anyone else who asks for `global` gets `403 global_template_forbidden`.

## Check the build

Poll the template with the `id` from the response until `state` is `ready`:

```bash
curl -s -H "Authorization: Bearer $ADMIN_TOKEN" https://api.example.com/v1/templates/<id>
```

A failed build ends in `failed`. Its `buildLogs` field says why.

Without [object storage](object-storage.md), the template exists only on the host that built it. All sandboxes from it then land on that host.

## Remove it

Delete the template to go back to the per-organization default:

```bash
curl -s -X DELETE -H "Authorization: Bearer $ADMIN_TOKEN" https://api.example.com/v1/templates/<id>
```

To build templates for one organization, from images, Dockerfiles or specs, see [Templates](../templates.md). A Dockerfile build needs clients to reach the object store: see [Let clients upload build contexts](object-storage.md#let-clients-upload-build-contexts).
