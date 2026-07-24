// Owned fixtures for integration tests. Every real-schema test seeds its own
// object graph here instead of reading ambient rows — the failure mode this
// prevents is a test that passes only because the dev DB happened to contain a
// template/org/host (e.g. `INSERT ... SELECT id FROM templates LIMIT 1`, which
// silently inserts nothing on a freshly-migrated DB). Each factory returns the
// id it created so the caller can wire relations and clean up. IDs are unique
// per process+call, so parallel suites never collide.
//
// Cleanup: delete the org last — bauth_organization cascades to credit_accounts
// and credit_ledger. sandboxes/hosts/templates are deleted explicitly by the
// suite that made them.

import type postgres from 'postgres';

type PG = ReturnType<typeof postgres>;

let seq = 0;
const uniq = (prefix: string) => `${prefix}_${process.pid}_${Date.now().toString(36)}_${seq++}`;

export async function makeOrg(pg: PG, opts: { id?: string; internal?: boolean } = {}): Promise<string> {
  const id = opts.id ?? uniq('org_test');
  await pg`INSERT INTO bauth_organization (id, name, slug, created_at, metadata)
           VALUES (${id}, ${'test org'}, ${id}, now(),
                   ${opts.internal ? pg.json({ internal: 'true' }) : null})`;
  return id;
}

export async function makeCreditAccount(
  pg: PG,
  orgId: string,
  balanceMicros = 0,
  opts: { negativeSince?: Date | null } = {},
): Promise<void> {
  await pg`INSERT INTO credit_accounts (org_id, balance_micros, negative_since, updated_at)
           VALUES (${orgId}, ${balanceMicros}, ${opts.negativeSince ?? null}, now())`;
}

export async function makeTemplate(
  pg: PG,
  opts: {
    id?: string;
    state?: string;
    hostId?: string | null;
    region?: string | null;
    buildLastOutputAt?: Date | null;
    buildLastHeartbeatAt?: Date | null;
  } = {},
): Promise<string> {
  const id = opts.id ?? uniq('tpl_test');
  await pg`INSERT INTO templates
           (id, name, version, kernel_path, rootfs_path, default_cpu, default_ram_mb, default_disk_gb, state,
            host_id, region, build_last_output_at, build_last_heartbeat_at, created_at)
           VALUES (${id}, ${id}, 'v1', '/x/vmlinux', '/x/rootfs.ext4', 1, 512, 2, ${opts.state ?? 'ready'},
                   ${opts.hostId ?? null}, ${opts.region ?? null}, ${opts.buildLastOutputAt ?? null},
                   ${opts.buildLastHeartbeatAt ?? null}, now())`;
  return id;
}

export async function makeHost(
  pg: PG,
  opts: { id?: string; state?: string; region?: string; lastHeartbeat?: Date } = {},
): Promise<string> {
  const id = opts.id ?? uniq('host_test');
  await pg`INSERT INTO hosts
           (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat, created_at)
           VALUES (${id}, ${opts.region ?? 'test-dc'}, 'tz', '203.0.113.97', ${opts.state ?? 'draining'}, 0, 0, 0,
                   ${opts.lastHeartbeat ?? new Date()}, now())`;
  return id;
}

// A template.build_* (or template.build_cancel) host_command, payload'd exactly
// like the real build dispatch (payload.templateId) so reconciler queries that
// join on `payload->>'templateId'` match it. templateId is optional here so
// sandbox-scoped lifecycle commands can be made too (pass op/sandboxId); when
// present it lands in payload.templateId (the column has no FK — host_commands
// .payload is opaque jsonb). Supports both maxAttempts (#190 retry-fencing) and
// finishedAt (#192 stall-detector timing).
export async function makeHostCommand(
  pg: PG,
  rel: { hostId: string; templateId?: string | null; sandboxId?: string | null },
  opts: {
    id?: string;
    op?: string;
    status?: string;
    createdAt?: Date;
    finishedAt?: Date | null;
    maxAttempts?: number;
  } = {},
): Promise<string> {
  const id = opts.id ?? uniq('cmd_test');
  const payload = rel.templateId ? { templateId: rel.templateId } : {};
  await pg`INSERT INTO host_commands
           (id, host_id, sandbox_id, op, payload, status, created_at, finished_at, max_attempts)
           VALUES (${id}, ${rel.hostId}, ${rel.sandboxId ?? null}, ${opts.op ?? 'template.build_from_image'},
                   ${pg.json(payload)}, ${opts.status ?? 'pending'},
                   ${opts.createdAt ?? new Date()}, ${opts.finishedAt ?? null}, ${opts.maxAttempts ?? 1})`;
  return id;
}

export async function makeSandbox(
  pg: PG,
  rel: { orgId: string; templateId: string; hostId?: string | null },
  opts: { id?: string; state?: string } = {},
): Promise<string> {
  const id = opts.id ?? uniq('sbx_test');
  await pg`INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, created_at)
           VALUES (${id}, ${rel.orgId}, ${rel.templateId}, ${rel.hostId ?? null}, ${opts.state ?? 'running'}, 1, 512, 2, now())`;
  return id;
}
