import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { dbGlobal } from './db/global';
import { cfgBool } from './config';
export const SOURCES = ['ChatGPT', 'Claude', 'Perplexity', 'Google search', 'Gemini or Google AI', 'GitHub', "LangChain or another framework's docs", 'MCP Registry or a directory', 'X (Twitter)', 'Hacker News', 'Reddit', 'YouTube', 'A friend or colleague', 'Kortix', 'Other'] as const;
export const Answer = z.object({ heard_from: z.enum(SOURCES).nullable(), heard_from_other: z.string().max(100).optional() }).strict().refine(b => b.heard_from === 'Other' || !b.heard_from_other, 'Other text requires Other');
export const Context = z.object({ utm_source: z.string().max(200).optional(), utm_medium: z.string().max(200).optional(), utm_campaign: z.string().max(200).optional(), referrer_host: z.string().max(253).optional() }).strict();
export const enabled = () => cfgBool('flags.signup_sources');
export async function captureSignup(userId: string, raw: unknown) {
  if (!enabled()) return;
  const c = Context.safeParse(raw ?? {});
  const v = c.success ? c.data : {};
  let host: string | null = null;
  try { const u = new URL('https://' + v.referrer_host); if (u.host === v.referrer_host && u.hostname !== 'platinum.dev' && !u.hostname.endsWith('.platinum.dev')) host = u.hostname; } catch {}
  await dbGlobal.execute(sql`INSERT INTO signup_sources (user_id, utm_source, utm_medium, utm_campaign, referrer_host) VALUES (${userId}, ${v.utm_source ?? null}, ${v.utm_medium ?? null}, ${v.utm_campaign ?? null}, ${host}) ON CONFLICT DO NOTHING`);
}
export async function readSignupSources(database: typeof dbGlobal) {
  return database.execute(sql`SELECT dimension, source, count(*) FILTER (WHERE created_at >= now() - interval '7 days')::int AS days_7, count(*)::int AS days_28 FROM signup_sources CROSS JOIN LATERAL (VALUES ('heard_from', heard_from), ('utm_source', utm_source), ('referrer_host', referrer_host)) AS dimensions(dimension, source) WHERE created_at >= now() - interval '28 days' GROUP BY dimension, source ORDER BY dimension, days_28 DESC, source`);
}
