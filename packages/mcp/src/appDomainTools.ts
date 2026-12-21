// Custom domain tools: hostnames of the user's own that serve an app
// (/v1/apps/:id/domains). Beside appTools.ts, with its rules: errors by code,
// answers within the budget, none under --confine-sandbox.
//
// Groups: read = app_domains_list; manage = app_domain_add, app_domain_verify
// and app_domain_remove.

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { domainToASCII } from 'node:url';
import { isIP } from 'node:net';
import { z } from 'zod';
import type { AppCustomDomain, Platinum } from '@platinum-dev/sdk';
import { ID_RE, answer, appErrorText, appIdSchema, errResult, refuse, type Permission } from './appTools.js';

// ── hostnames: the API's normalizeCustomDomain, minus its own-domain check ──

const LABEL = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
const SPECIAL = ['localhost', 'local', 'internal', 'invalid', 'test', 'example', 'home.arpa'];

/** The hostname as the API stores it (lowercase, no trailing dot, IDN as punycode), or why it cannot be one. */
export function normalizeHostname(raw: string): { hostname: string } | { error: string } {
  let h = raw.trim().toLowerCase();
  if (!h) return { error: 'hostname is required' };
  if (/\s/.test(h)) return { error: 'hostname cannot contain spaces' };
  if (h.includes('://')) return { error: 'give the hostname only, without http:// or https://' };
  if (/[/?#@\\]/.test(h)) return { error: 'give the hostname only, without a path, query or credentials' };
  if (h.includes('*')) return { error: 'wildcard domains are not supported; add each hostname' };
  if (h.startsWith('[') || isIP(h)) return { error: 'an IP address cannot be a custom domain; use a hostname' };
  if (h.includes(':')) return { error: 'give the hostname without a port' };
  if (h.endsWith('.')) h = h.slice(0, -1);
  if (/[^\x00-\x7f]/.test(h)) h = domainToASCII(h) || h;
  if (h.includes('_')) return { error: 'a hostname cannot contain underscores' };
  if (h.length > 253) return { error: 'hostname is longer than 253 characters' };
  const labels = h.split('.');
  if (labels.length < 2) return { error: 'use a fully qualified domain such as app.example.com' };
  if (labels.some((l) => l.length < 1 || l.length > 63 || !LABEL.test(l))) return { error: 'hostname has a label that is not valid in DNS' };
  if (/^\d+$/.test(labels[labels.length - 1]!)) return { error: 'the top-level domain cannot be numeric' };
  if (SPECIAL.some((d) => h === d || h.endsWith(`.${d}`))) return { error: `${h} is not a public domain` };
  return { hostname: h };
}

// ── shapes ──────────────────────────────────────────────────────────────────

const domainIdSchema = z.string().min(1).max(128).regex(ID_RE, 'invalid domain id').describe('Custom domain id, from app_domains_list.');
const domainOut = z.object({
  domain_id: z.string(), hostname: z.string(), status: z.string(), verified_at: z.string().nullable(),
  failing_since: z.string().nullable(), reason: z.string().nullable(),
  dns: z.object({
    txt: z.object({ host: z.string(), value: z.string() }), cname: z.object({ host: z.string(), target: z.string() }),
    is_apex: z.boolean(), apex_note: z.string().nullable(),
  }).nullable(),
});

/** A domain's own fields and, unless its DNS is in order, the records it needs. */
function domainView(d: AppCustomDomain) {
  const inOrder = (d.status === 'verified' || d.status === 'active') && !d.failing_since;
  const dns = !inOrder && d.dns_instructions ? {
    txt: { host: d.dns_instructions.txt.host, value: d.dns_instructions.txt.value },
    cname: { host: d.dns_instructions.cname.host, target: d.dns_instructions.cname.target },
    is_apex: d.dns_instructions.is_apex === true, apex_note: d.dns_instructions.apex_note ?? null,
  } : null;
  return {
    domain_id: d.id, hostname: d.hostname, status: String(d.status), verified_at: d.verified_at ?? null,
    failing_since: d.failing_since ?? null, reason: d.reason?.code ?? null, dns,
  };
}
function domainLines(v: ReturnType<typeof domainView>): string[] {
  const lines = [`${v.hostname} (${v.domain_id}): ${v.status}${v.verified_at ? `, verified ${v.verified_at}` : ''}`];
  if (v.failing_since) lines.push(`its DNS checks fail since ${v.failing_since}`);
  if (v.reason) lines.push(`${v.reason}: ${appErrorText(v.reason) ?? 'its last check failed'}`);
  if (v.dns) {
    lines.push(`needs TXT ${v.dns.txt.host} = ${v.dns.txt.value}`, `needs CNAME ${v.dns.cname.host} -> ${v.dns.cname.target}`);
    if (v.dns.apex_note) lines.push(v.dns.apex_note);
  }
  return lines;
}

export function registerAppDomainTools(server: McpServer, client: Platinum, opts: { can: (p: Permission) => boolean }): void {
  const { can } = opts;

  if (can('read')) server.registerTool('app_domains_list', {
    title: 'List app domains',
    description: 'The custom hostnames of an app, whether each is verified, and the DNS records one that is pending, suspended or failing needs.',
    inputSchema: { app_id: appIdSchema },
    outputSchema: { app_id: z.string(), domains: z.array(domainOut), truncated: z.boolean() },
    annotations: { readOnlyHint: true },
  }, async ({ app_id }) => {
    try {
      const rows = (await client.apps.domains.list(app_id)).slice(0, 100).map(domainView);
      return answer((shown) => [
        ...(rows.length ? shown.domains.flatMap(domainLines) : ['(no custom domains)']),
        ...(shown.truncated ? [`[… only the first ${shown.domains.length} domains shown]`] : []),
      ], { app_id, domains: rows }, ['domains']);
    } catch (e) { return errResult(e, app_id); }
  });

  if (can('manage')) server.registerTool('app_domain_add', {
    title: 'Add app domain',
    description: 'Add a hostname you own to an app. Set the DNS records the answer names, then call app_domain_verify.',
    inputSchema: {
      app_id: appIdSchema,
      hostname: z.string().min(1).max(300).describe('A hostname such as app.example.com (an IDN or a trailing dot is fine).'),
    },
    outputSchema: { app_id: z.string(), domain: domainOut },
    annotations: { destructiveHint: false, idempotentHint: false },
  }, async ({ app_id, hostname }) => {
    try {
      const n = normalizeHostname(hostname);
      if ('error' in n) throw refuse(n.error);
      const v = domainView(await client.apps.domains.add(app_id, n.hostname));
      return answer([`added to ${app_id}:`, ...domainLines(v), 'then call app_domain_verify'], { app_id, domain: v });
    } catch (e) { return errResult(e, app_id); }
  });

  if (can('manage')) server.registerTool('app_domain_verify', {
    title: 'Verify app domain',
    description: "Check a custom hostname's DNS now; once verified it serves the app.",
    inputSchema: { app_id: appIdSchema, domain_id: domainIdSchema },
    outputSchema: { app_id: z.string(), domain: domainOut },
    annotations: { destructiveHint: false, idempotentHint: true },
  }, async ({ app_id, domain_id }) => {
    try {
      const v = domainView(await client.apps.domains.verify(app_id, domain_id));
      return answer(domainLines(v), { app_id, domain: v });
    } catch (e) { return errResult(e, app_id); }
  });

  if (can('manage')) server.registerTool('app_domain_remove', {
    title: 'Remove app domain',
    description: 'Remove a custom hostname from an app; it stops serving the app.',
    inputSchema: { app_id: appIdSchema, domain_id: domainIdSchema },
    outputSchema: { app_id: z.string(), domain_id: z.string(), deleted: z.boolean() },
    annotations: { destructiveHint: true, idempotentHint: true },
  }, async ({ app_id, domain_id }) => {
    try {
      const r = await client.apps.domains.remove(app_id, domain_id);
      return answer([`removed domain ${domain_id} from ${app_id}`], { app_id, domain_id, deleted: r.deleted === true });
    } catch (e) { return errResult(e, app_id); }
  });
}
