// Admin-panel access gate.
//
// Stacked on top of the existing Better Auth role check:
//
//   1. IP allowlist  (PT_ADMIN_IP_ALLOWLIST="1.2.3.4,5.6.0.0/16")
//      Hard-blocks every request to /_admin/* and /internal/admin/*
//      whose client IP isn't in the list. Empty list / unset env var
//      means "no IP gate" — the existing role check stays the only line
//      of defence, same as before this file existed. Set the env var to
//      lock the panel down to a handful of operator IPs.
//
//   2. Audit log of admin endpoint hits (success AND failure).
//      Forensics for "who looked at the host topology last Tuesday".
//
// We keep the gate before the route handler so denied requests never
// touch the DB. Hot-path cost is one IP parse + list scan (≤ 64 entries,
// microseconds).
//
// Client-IP extraction is intentionally simple:
//   - X-Forwarded-For leftmost  (Vercel + Caddy both populate this with
//     the original client at position 0)
//   - X-Real-IP                 (Caddy sets this from its peer when no
//     XFF chain exists — direct-to-Caddy access)
//   - fallback "0.0.0.0"        (will never match an allowlist; denies
//     when the gate is active and headers are missing)
//
// Spoofing X-Forwarded-For requires the attacker to reach Bun without
// going through Caddy. Bun binds 127.0.0.1 in our prod systemd unit; if
// someone has shell on the box they've already won. This level of trust
// matches Caddy/Vercel best-practice and keeps the surface tiny.

import type { Context, MiddlewareHandler } from 'hono';
import { db } from './db/client';
import { dbGlobal } from './db/global';
import { auditEvents } from './db/schema';

type CidrV4 = { base: number; mask: number };
type Rule   = { kind: 'cidr4'; v: CidrV4 } | { kind: 'exact'; v: string };

function parseV4(ip: string): number | null {
  const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const parts = [+m[1], +m[2], +m[3], +m[4]];
  if (parts.some(p => p < 0 || p > 255)) return null;
  // >>> 0 forces unsigned 32-bit so the CIDR mask AND doesn't return a
  // sign-extended negative for high-half addresses (≥128.x.x.x).
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function parseRule(s: string): Rule | null {
  const t = s.trim();
  if (!t) return null;
  const slash = t.indexOf('/');
  if (slash > 0) {
    const ipStr = t.slice(0, slash);
    const bits  = parseInt(t.slice(slash + 1));
    const base  = parseV4(ipStr);
    if (base == null || !Number.isFinite(bits) || bits < 0 || bits > 32) return null;
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return { kind: 'cidr4', v: { base: base & mask, mask } };
  }
  // No slash — exact match. We don't (yet) CIDR-parse IPv6; an IPv6
  // entry without slash is matched verbatim against the incoming string.
  return { kind: 'exact', v: t };
}

function compileList(env: string | undefined): Rule[] {
  if (!env) return [];
  return env.split(',').map(s => parseRule(s)).filter((r): r is Rule => r != null);
}

function ipMatches(ip: string, rules: Rule[]): boolean {
  if (!rules.length) return true;  // no allowlist configured → permit
  const v4 = parseV4(ip);
  for (const r of rules) {
    if (r.kind === 'exact' && r.v === ip) return true;
    if (r.kind === 'cidr4' && v4 != null && (v4 & r.v.mask) === r.v.base) return true;
  }
  return false;
}

const ADMIN_RULES = compileList(process.env.PT_ADMIN_IP_ALLOWLIST);

export function adminAllowlistEnabled(): boolean {
  return ADMIN_RULES.length > 0;
}

function extractClientIp(c: Context): string {
  const xff = c.req.header('x-forwarded-for');
  if (xff) {
    // Leftmost = original client; rest are proxy hops added on the way in.
    const left = xff.split(',')[0]?.trim();
    if (left) return left;
  }
  const xri = c.req.header('x-real-ip');
  if (xri) return xri.trim();
  return '0.0.0.0';
}

// Fire-and-forget audit. Swallow errors — the admin gate MUST NOT fail
// a request because the audit insert hiccupped (would self-DoS the
// operator panel during DB pressure).
async function logAdminHit(ip: string, path: string, allowed: boolean) {
  try {
    await dbGlobal.insert(auditEvents).values({
      id: 'audit_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
      orgId: null,
      action: allowed ? 'admin.access.allowed' : 'admin.access.denied',
      resourceType: 'admin-panel',
      resourceId: path,
      ip,
      actorType: 'admin_token',
      status: allowed ? 'ok' : 'denied',
      metadata: { allowlist_active: ADMIN_RULES.length > 0 },
    });
  } catch { /* swallow */ }
}

// Middleware factory. Apply to /_admin/* (static HTML) and
// /internal/admin/* (API endpoints). Returns plain 403 so drive-by
// scanners don't get a fingerprintable error shape.
export function makeAdminGate(opts: { logHits: boolean }): MiddlewareHandler {
  return async (c, next) => {
    const ip = extractClientIp(c);
    const allowed = ipMatches(ip, ADMIN_RULES);
    const path = c.req.path;

    if (!allowed) {
      if (opts.logHits) void logAdminHit(ip, path, false);
      return c.text('forbidden', 403);
    }
    if (opts.logHits) void logAdminHit(ip, path, true);
    await next();
  };
}
