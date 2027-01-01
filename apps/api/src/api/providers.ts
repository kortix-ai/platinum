// Cloud-provider credentials + provisioning endpoints. Admin-only (mounted
// under /internal/admin/ which the global server.ts middleware already gates
// on auth.role === 'admin'). Plaintext credentials enter via POST body and
// are encrypted (AES-256-GCM, PT_SECRETS_KEY) before INSERT — nothing sits
// at rest in plaintext, nothing logs the secret.
//
// Provisioning is one shot per click: decrypt creds, mint a bootstrap token,
// fork `infra/scripts/providers/<kind>.sh` with the creds in env, return
// {provider_id, instance_id, public_ip, bootstrap_token, install_command}.
// host-install.sh on the new instance does the rest (apt + ch + host-agent
// + register) and the registered row carries provider+provider_instance_id
// so the operator can map a host_id back to a cloud instance.
//
// What's deliberately NOT here:
//   - per-user-bring-your-own-creds (only admin-set, fleet-wide)
//   - automatic GPU vfio bind (host-install.sh handles it for vfio-capable SKUs)
//   - termination via this API (delete the cloud instance manually; the host
//     will fall off the cluster naturally on next reconciler cycle as 'lost'
//     after 5 min, then 'gone' on operator action). Wiring terminate per
//     provider is a follow-up — keep this PR small.

import { publicApiUrlForHost } from '../publicUrl';
import { Hono } from 'hono';
import { z } from 'zod';
import { ulid } from 'ulid';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { db } from '../db/client';
import { cloudProviders, hostBootstrapTokens } from '../db/schema';
import { eq } from 'drizzle-orm';
import { sha256Hex } from '../crypto';
import { encryptJson, decryptJson } from '../secrets';
import type { AuthCtx } from '../auth';
import { audit } from '../audit';

// Per-kind credential schemas — strict so a typo in a key name fails at POST
// time, not silently inside the provider script.
const AwsCreds      = z.object({ accessKeyId: z.string().min(16), secretAccessKey: z.string().min(20), region: z.string().min(3) });
const ScalewayCreds = z.object({ accessKey:   z.string().min(16), secretKey:       z.string().min(20), projectId: z.string().uuid(), orgId: z.string().uuid().optional() });
const HetznerCreds  = z.object({ apiToken:    z.string().min(20) });

const CredsByKind = { aws: AwsCreds, scaleway: ScalewayCreds, hetzner: HetznerCreds } as const;
type Kind = keyof typeof CredsByKind;

const CreateBody = z.object({
  kind: z.enum(['aws', 'scaleway', 'hetzner']),
  name: z.string().min(1).max(64),
  defaultRegion: z.string().optional(),
  credentials: z.record(z.string(), z.any()),
});

const ProvisionBody = z.object({
  sku: z.string().min(1),                 // provider-native SKU name (g4dn.metal, L4-1-24G, GEX44, ...)
  region: z.string().optional(),          // override default_region
  label: z.string().optional(),           // friendly name for the bootstrap-token row
  bootstrapTtlSeconds: z.number().int().min(60).max(86400).optional(),
});

function requireAdmin(c: any): Response | null {
  const auth: AuthCtx = c.get('auth');
  if (auth?.role !== 'admin') return c.json({ error: 'admin only', code: 'forbidden' }, 403);
  return null;
}

// Strip the encrypted blob from list responses — operators never see ciphertext
// (no value, looks scary). Decryption happens only at provision time, in-proc.
function publicShape(row: any) {
  return {
    id: row.id, kind: row.kind, name: row.name,
    defaultRegion: row.defaultRegion ?? row.default_region ?? null,
    createdAt: row.createdAt ?? row.created_at,
    createdBy: row.createdBy ?? row.created_by ?? null,
  };
}

export const providersRoute = new Hono<{ Variables: { auth: AuthCtx } }>()

  .get('/providers', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const rows = await db.select().from(cloudProviders).orderBy(cloudProviders.createdAt);
    return c.json(rows.map(publicShape));
  })

  .post('/providers', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const body = CreateBody.parse(await c.req.json());
    const schema = CredsByKind[body.kind as Kind];
    const creds  = schema.parse(body.credentials);
    const id   = `cp_${ulid()}`;
    const auth = c.get('auth');
    await db.insert(cloudProviders).values({
      id, kind: body.kind, name: body.name,
      defaultRegion: body.defaultRegion ?? null,
      secretsEnc: encryptJson(creds),
      createdBy: auth?.userId ?? auth?.apiKeyId ?? 'admin',
    });
    await audit(c, 'provider.created', { resourceType: 'provider', resourceId: id,
      metadata: { kind: body.kind, name: body.name } });
    return c.json({ id, kind: body.kind, name: body.name }, 201);
  })

  .delete('/providers/:id', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const id = c.req.param('id');
    const r = await db.delete(cloudProviders).where(eq(cloudProviders.id, id)).returning({ id: cloudProviders.id });
    if (!r.length) return c.json({ error: 'not found' }, 404);
    await audit(c, 'provider.deleted', { resourceType: 'provider', resourceId: id,
      metadata: {} });
    return c.json({ ok: true, id });
  })

  // Provision a new sandbox host using this provider's creds.
  // Synchronous-ish: we wait for the provider script to return the instance
  // info (creating the cloud instance is usually 30-60s) but DO NOT wait for
  // the host to finish its own bootstrap+register cycle. The caller can poll
  // /internal/admin/hosts.json filtering on provider_instance_id to watch.
  .post('/providers/:id/provision-host', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const id = c.req.param('id');
    const body = ProvisionBody.parse(await c.req.json());
    const [p] = await db.select().from(cloudProviders).where(eq(cloudProviders.id, id)).limit(1);
    if (!p) return c.json({ error: 'provider not found' }, 404);

    const creds = decryptJson<Record<string, string>>(p.secretsEnc);
    const region = body.region ?? p.defaultRegion ?? creds.region ?? '';
    if (!region) return c.json({ error: 'no region — supply body.region or set provider.default_region' }, 400);

    const apiUrl = publicApiUrlForHost(c.req.header('host'));

    // Mint a bootstrap token first so we can pass it to the script that
    // runs host-install.sh on the new box. install.sh consumes the bootstrap
    // token via /v1/admin/hosts/register one-shot; from that point on the
    // host-agent uses ADMIN_TOKEN to poll.
    const btSecret = `htok_${randomB32(16)}`;
    const btHash   = await sha256Hex(btSecret);
    const btId     = `htok_${ulid()}`;
    const ttlMs    = (body.bootstrapTtlSeconds ?? 3600) * 1000;
    const auth     = c.get('auth');
    await db.insert(hostBootstrapTokens).values({
      id: btId, tokenHash: btHash,
      label: body.label ?? `${p.kind}/${body.sku}/${Date.now()}`,
      region,
      createdBy: auth?.userId ?? 'admin-token',
      expiresAt: new Date(Date.now() + ttlMs),
    });

    // Locate the provider script. Two candidate paths so this works in dev
    // (./infra/scripts/...) and on prod (/opt/platinum/infra/scripts/...).
    const scriptCandidates = [
      `${process.cwd()}/../../infra/scripts/providers/${p.kind}.sh`,
      `/opt/platinum/infra/scripts/providers/${p.kind}.sh`,
    ];
    const script = scriptCandidates.find(existsSync);
    if (!script) return c.json({ error: `provider script not found for kind=${p.kind}`, looked_at: scriptCandidates }, 500);

    // Spawn the provider script. Creds go in env (scoped to this child only).
    // The script writes one JSON object to stdout on success.
    //
    // An allowlist, never `...process.env`: the script forwards its env to
    // host-install.sh over SSH, which writes it to /etc/platinum/host.env on a
    // host that runs tenants' microVMs. The control plane's ADMIN_TOKEN is
    // never sent — a host registers with the one-shot bootstrap token and gets
    // its own confined key (host-install.sh, "Per-host keys … are preferred");
    // a bare ADMIN_TOKEN on a host turns one guest escape into every org.
    const env: NodeJS.ProcessEnv = {
      ...pickEnv(process.env, PROVISION_ENV_PASSTHROUGH),
      PROVIDER_KIND: p.kind, PROVIDER_ID: p.id,
      PT_API_URL: apiUrl,
      PT_BOOTSTRAP_TOKEN: btSecret,
      PROVIDER_REGION: region, PROVIDER_SKU: body.sku,
      ...credsToEnv(p.kind as Kind, creds),
    };
    const stdout = await new Promise<string>((resolve, reject) => {
      const child = spawn('bash', [script, body.sku, region], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '', err = '';
      child.stdout.on('data', (b) => { out += b; });
      child.stderr.on('data', (b) => { err += b; });
      child.on('close', (code) => code === 0 ? resolve(out) : reject(new Error(`provider script exit ${code}: ${err.slice(-400)}`)));
    });

    // Last line of stdout is the JSON envelope; everything before is human-readable log.
    const last = stdout.trim().split('\n').filter(Boolean).pop()!;
    let envelope: any;
    try { envelope = JSON.parse(last); }
    catch { return c.json({ error: 'provider script did not emit JSON', tail: stdout.slice(-500) }, 500); }

    await audit(c, 'provider.host_provisioned', { resourceType: 'provider', resourceId: p.id,
      metadata: { kind: p.kind, region, sku: body.sku } });
    return c.json({
      provider_id: p.id,
      bootstrap_token_id: btId,
      bootstrap_token: btSecret,
      ...envelope,
    }, 201);
  });

// Per-kind env-var mapping — the provider scripts expect these exact names so
// they can be invoked manually with the same creds when debugging.
function credsToEnv(kind: Kind, c: Record<string, string>): NodeJS.ProcessEnv {
  switch (kind) {
    case 'aws':      return { AWS_ACCESS_KEY_ID: c.accessKeyId, AWS_SECRET_ACCESS_KEY: c.secretAccessKey, AWS_REGION: c.region };
    case 'scaleway': return { SCW_ACCESS_KEY: c.accessKey, SCW_SECRET_KEY: c.secretKey, SCW_PROJECT_ID: c.projectId, SCW_ORG_ID: c.orgId ?? '' };
    case 'hetzner':  return { HCLOUD_TOKEN: c.apiToken };
  }
}

// Crockford base32, no I/L/O/U — same as ulid alphabet. Avoids ambiguity in tokens.
function randomB32(len: number): string {
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  let out = '';
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return out;
}

/**
 * What a provider script may read from the control plane's environment
 * (infra/scripts/providers/*.sh): process basics plus the host install
 * inputs those scripts forward. Nothing else — in particular no admin token.
 */
export const PROVISION_ENV_PASSTHROUGH = [
  'PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'SSH_AUTH_SOCK',
  'PT_DATABASE_URL', 'PT_EDGE_HMAC_SECRET', 'PT_SENTRY_DSN', 'PT_SENTRY_ENV',
  'PT_HEARTBEAT_URL', 'PT_HEARTBEAT_INTERVAL_S', 'PT_ONFAILURE_URL',
  'PT_AWS_KEY_NAME', 'PT_AWS_PEM_PATH', 'PT_AWS_SG_ID', 'PT_AWS_SUBNET_ID', 'PT_SCW_SSH_KEY_PATH', 'SCRIPT_REPO',
] as const;

export function pickEnv(src: NodeJS.ProcessEnv, keys: readonly string[]): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const k of keys) if (src[k] !== undefined) out[k] = src[k];
  return out;
}
