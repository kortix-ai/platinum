# Scaleway bare-metal integration — design

**Status:** stub endpoint shipped (`POST /v1/admin/hosts/providers/scaleway/provision` returns 501 with the planned shape). Implementation is sized at ~1–2 days; this doc is the spec.

## Why

Today a new host means: rent the box from Scaleway → wait → SSH in → run the bootstrap installer (the `htok_…` flow we ship today). The integration removes the last two steps: the dashboard rents the box, waits, and the host self-installs via cloud-init. Operator clicks `+ provision host`, picks zone + commercial type, walks away.

## Surface

```http
POST /v1/admin/hosts/providers/scaleway/provision
Authorization: Bearer <ADMIN_TOKEN or super-admin session>
Content-Type: application/json

{
  "zone":               "fr-par-2",                  // fr-par-1|2|3 · nl-ams-1|2 · pl-waw-1|2|3
  "commercial_type":    "EM-B130E-NVMe-64G",         // Scaleway bare-metal offer name
  "scaleway_api_key":   "scw_secret_…",              // user-supplied; encrypted at rest
  "scaleway_project_id": "0000…",                    // optional, defaults to project bound to the API key
  "label":              "us-east-1 expansion",       // operator-friendly name; copied to host_bootstrap_tokens.label
  "ttl_seconds":        7200                         // bootstrap token expiry; default 1 h
}

→ 202 Accepted
{
  "provider":      "scaleway",
  "server_id":     "11111111-2222-3333-4444-555555555555",
  "zone":          "fr-par-2",
  "ip":            null,                              // populated by poller
  "state":         "provisioning",                    // → installing → ready | failed
  "host_id":       null,                              // populated when host self-registers
  "bootstrap_token_id": "htok_…",
  "audit_url":     "https://console.scaleway.com/baremetal/servers/…"
}
```

Poll `GET /v1/admin/hosts/providers/scaleway/provisions/:server_id` to track:

| state | meaning |
|---|---|
| `provisioning` | Scaleway is racking the server (3–8 min for most SKUs) |
| `installing`   | OS provisioned, cloud-init is running our installer |
| `ready`        | host has self-registered, visible in `/v1/admin/hosts` |
| `failed`       | check `error_message`; the row keeps the Scaleway server_id so the operator can debug or `DELETE` to release it |

`DELETE /v1/admin/hosts/providers/scaleway/provisions/:server_id`
→ Scaleway `DELETE /baremetal/v1/zones/{zone}/servers/{id}` + remove the matching host from our registry. **Irreversible** — Scaleway destroys the disks.

## Implementation

### 1. Encrypted credential storage

New table `org_provider_credentials`:

```sql
CREATE TABLE org_provider_credentials (
  org_id     text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  provider   text NOT NULL,        -- 'scaleway'
  ciphertext bytea NOT NULL,       -- AEAD: XChaCha20-Poly1305
  nonce      bytea NOT NULL,
  kid        text NOT NULL,        -- KEK id (rotation)
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, provider)
);
```

KEK is HKDF-derived from `PT_SIG_PRIVATE_KEY` (already pinned in prod env) with info `aec-provider-credentials-v1`. Rotation: add new `kid`, decrypt-with-old / encrypt-with-new on next read.

Alternative: don't store the key at all. Make every call require the API key in the request body. Worse UX (operator pastes the key each time) but zero secret at rest. Default to **stored**, gate behind `PT_PROVIDER_STORE_CREDENTIALS=1`.

### 2. Scaleway client

Thin wrapper around `https://api.scaleway.com/baremetal/v1`. Three calls used:

| HTTP | Path | When |
|---|---|---|
| `GET` | `/zones/{zone}/offers?per_page=100` | populate the commercial_type picker |
| `POST` | `/zones/{zone}/servers` | provision the box (body below) |
| `GET` | `/zones/{zone}/servers/{id}` | poll until `status=ready`, then `ssh_user/ssh_keys/ip` are populated |

Body for create:
```json
{
  "name": "aec-<label>",
  "offer_id": "<resolved from commercial_type>",
  "os_id":   "<latest Ubuntu 24.04 LTS image id, looked up via GET /zones/{zone}/os>",
  "ssh_key_ids": ["<one preloaded into Scaleway project — provider supplies the public key>"],
  "tags": ["managed-by=platinum", "label=<label>"],
  "install": {
    "os_id": "<same>",
    "hostname": "aec-<host_id-suffix>",
    "service_user": "ubuntu",
    "user_data": {
      "cloud-init": "<base64-encoded yaml — see below>"
    }
  }
}
```

### 3. cloud-init payload

Inlined into `user_data` at provision time. The bootstrap token is baked in so the new box self-installs without intervention:

```yaml
#cloud-config
package_update: true
runcmd:
  - |
    export API_URL='${CP_PUBLIC_URL}'
    export TOKEN='${BOOTSTRAP_TOKEN}'   # htok_… already minted in step 4
    curl -fsSL -H "Authorization: Bearer $TOKEN" "$API_URL/install.sh" | sudo bash -s -- "$TOKEN" "$API_URL"
```

The installer already exists (the one we serve at `/install.sh`). cloud-init runs as root post-boot, so no extra plumbing.

### 4. Provision orchestration

```
sequenceDiagram
  Dashboard->>CP: POST /v1/admin/hosts/providers/scaleway/provision { zone, type, key, label }
  CP->>CP: decrypt org's stored API key (or use body's)
  CP->>CP: mint host_bootstrap_tokens row (htok_…, label, region=zone-prefix)
  CP->>Scaleway: POST /baremetal/v1/zones/<zone>/servers { os_id, offer_id, user_data: cloud-init }
  Scaleway-->>CP: 201 { id, status: "provisioning" }
  CP->>DB: insert provider_provisions row (server_id, htok_id, state=provisioning)
  CP-->>Dashboard: 202 { server_id, state: "provisioning" }

  loop every 30 s
    CP->>Scaleway: GET /servers/<id>
    Scaleway-->>CP: { status, ip }
    CP->>DB: update state, ip
  end

  Note over Scaleway,host-agent: status=ready → Scaleway boots Ubuntu → cloud-init runs<br/>→ /install.sh → host-agent registers via htok_…

  host-agent->>CP: POST /internal/hosts/register (Bearer htok_…)
  CP->>DB: insert hosts row, mark bootstrap token used, link provider_provisions.host_id
  Dashboard-->>Dashboard: poll /v1/admin/hosts → new host appears, state=ready
```

### 5. New table

```sql
CREATE TABLE host_provisions (
  id              text PRIMARY KEY,                  -- 'prv_<ulid>'
  provider        text NOT NULL,                     -- 'scaleway'
  provider_ref    text NOT NULL,                     -- e.g. Scaleway server_id (UUID)
  zone            text NOT NULL,
  commercial_type text,
  state           text NOT NULL,                     -- provisioning|installing|ready|failed
  error_message   text,
  ip              text,
  ssh_user        text,
  org_id          text REFERENCES orgs(id),          -- billed back to this org
  bootstrap_token_id text REFERENCES host_bootstrap_tokens(id),
  host_id         text REFERENCES hosts(id),         -- set when host self-registers
  audit_url       text,                              -- link to Scaleway console
  created_at      timestamptz NOT NULL DEFAULT now(),
  finished_at     timestamptz
);
CREATE INDEX host_provisions_active_idx ON host_provisions(state, provider) WHERE state IN ('provisioning','installing');
```

### 6. Billing / lifecycle

Scaleway invoices the user's Scaleway account directly — Platinum doesn't touch payments. We **DO** surface "provider cost / hour" in the host row so the dashboard can show running spend (looked up from Scaleway's `/offers` price field at provision time, cached).

`DELETE /v1/admin/hosts/providers/scaleway/provisions/:server_id`:
1. Drain the host (refuse if non-zero sandbox count or force=true)
2. Call Scaleway `DELETE /servers/{id}` (destroys disks, stops billing)
3. Remove the `hosts` row + the `host_provisions` row

Auto-drain trigger: if the Scaleway server hits status `error` or `out_of_stock` post-provision, mark host quarantined + alert via webhook (`host.unhealthy`).

## Why not write it today

Sized at ~1–2 days. Three pieces that need real care:
1. **Secret storage** — AEAD with KEK rotation, never log the key, redact in audit_events.
2. **Provision poller** — handle Scaleway's 5–10 min provisioning window, retries on rate-limit (429), distinguish transient failures (retryable) from permanent (no inventory, billing limit).
3. **Failure rollback** — if cloud-init fails to register within 15 min of `status=ready`, mark provision failed AND release the Scaleway server so the user isn't billed for a dead box.

The bootstrap-token + `/install.sh` flow we ship today covers the same outcome with one extra step (operator runs the curl) and zero new attack surface. Scaleway integration is pure UX, not capability.

## Other providers

Same shape works for Hetzner, OVHcloud Eco/Advance, Equinix Metal, IBM Cloud, Latitude.sh. The cloud-init payload is provider-neutral — only the create-server call differs. `provider` column is the discriminator. Adding a second provider = ~half a day.
