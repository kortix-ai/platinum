// Agent profiles: storage, validation, and what a profile turns into on a create.
//
// The one thing a profile does at runtime is expandForCreate: POST /v1/sandboxes
// with `profile` gets the profile's keys as ordinary `secrets:` attach entries and
// its model settings as env. Everything about how a key reaches the network
// (placeholder, proxy swap, owner/admin gate, host support) stays the secrets
// path's, unchanged.

import { ulid } from 'ulid';
import { and, asc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { dbGlobal } from '../db/global';
import { orgSecrets, SECRET_NAME_RE } from '../orgSecrets/schema';
import { SecretInputError } from '../api/secrets';
import { agentProfiles, type ProfileAgents, type ProfileKeys, type ProfileProviderSettings } from './schema';
import { AGENTS, agentById, providerById } from './catalog';
import { expandProfile, hostOf, parseProviderSettings } from './expand';

export type ProfileRow = typeof agentProfiles.$inferSelect;

/** Live profiles one org may hold. */
export const MAX_PROFILES_PER_ORG = 100;
// A leading ~ and a trailing [1m] are how some providers name "latest" and the 1M-context variant.
const MODEL_RE = /^[A-Za-z0-9~][A-Za-z0-9._:/@-]{0,127}(\[1m\])?$/;
const isProfileId = (s: string) => /^apf_[0-9A-HJKMNP-TV-Z]{26}$/.test(s);

export function parseName(raw: unknown): string {
  if (typeof raw !== 'string' || !SECRET_NAME_RE.test(raw)) {
    throw new SecretInputError('name must be 1-64 characters: lowercase letters, digits, - and _, starting with a letter', 'invalid_name');
  }
  return raw;
}

export function parseDefaultAgent(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string' || !agentById(raw)) {
    throw new SecretInputError(`default_agent must be one of ${AGENTS.map((a) => a.id).join(', ')}`, 'invalid_agent');
  }
  return raw;
}

/** `agents`: {agent: {provider?, model?}}. A provider must be one the agent can use. */
export function parseAgents(raw: unknown): ProfileAgents {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new SecretInputError('agents must be an object keyed by agent');
  const out: ProfileAgents = {};
  for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
    const agent = agentById(id);
    if (!agent) throw new SecretInputError(`unknown agent ${JSON.stringify(id)}`, 'invalid_agent');
    if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new SecretInputError(`agents.${id} must be an object`);
    const { provider, model } = v as Record<string, unknown>;
    const entry: { provider?: string; model?: string } = {};
    if (provider !== undefined && provider !== null && provider !== '') {
      if (typeof provider !== 'string' || !agent.providers.includes(provider)) {
        throw new SecretInputError(`${agent.label} can use ${agent.providers.join(', ')}`, 'invalid_provider');
      }
      entry.provider = provider;
    }
    if (model !== undefined && model !== null && model !== '') {
      if (typeof model !== 'string' || !MODEL_RE.test(model)) throw new SecretInputError(`agents.${id}.model is not a model id`, 'invalid_model');
      entry.model = model;
    }
    out[id] = entry;
  }
  return out;
}

/**
 * `keys`: {provider: secret id or name}, null removes one. Each secret must be a
 * live placeholder-mode secret of this org whose allow list reaches the
 * provider's API host; otherwise attaching it would arm nothing the agent uses.
 */
export async function resolveKeys(
  orgId: string, raw: unknown, base: ProfileKeys = {}, settings: ProfileProviderSettings = {},
): Promise<ProfileKeys> {
  if (raw === undefined) return base;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new SecretInputError('keys must be an object keyed by provider');
  const out: ProfileKeys = { ...base };
  const wanted: [string, string][] = [];
  for (const [provider, ref] of Object.entries(raw as Record<string, unknown>)) {
    if (!providerById(provider)) throw new SecretInputError(`unknown provider ${JSON.stringify(provider)}`, 'invalid_provider');
    if (ref === null) { delete out[provider]; continue; }
    if (typeof ref !== 'string' || ref === '') throw new SecretInputError(`keys.${provider} must be a secret id or name`);
    wanted.push([provider, ref]);
  }
  if (!wanted.length) return out;
  const refs = wanted.map(([, r]) => r);
  const rows = await dbGlobal.select().from(orgSecrets).where(and(
    eq(orgSecrets.orgId, orgId), isNull(orgSecrets.deletedAt),
    sql`(${inArray(orgSecrets.id, refs)} or ${inArray(orgSecrets.name, refs)})`,
  ));
  for (const [provider, ref] of wanted) {
    const p = providerById(provider)!;
    const s = rows.find((r) => r.id === ref || r.name === ref);
    if (!s) throw new SecretInputError(`no secret ${JSON.stringify(ref)} in this organization`, 'secret_not_found', 404);
    if (s.mode !== 'placeholder') {
      throw new SecretInputError(`secret ${s.name} must be in placeholder mode to act as ${p.env}`, 'secret_wrong_mode', 409);
    }
    const host = hostOf(p, settings);
    if (!s.allow.includes(host)) {
      throw new SecretInputError(`secret ${s.name} does not allow ${host}, the ${p.label.replace(/ API key$/, '')} API`, 'secret_wrong_host', 409);
    }
    if (p.headers && !s.headers.includes(p.headers[0]!)) {
      throw new SecretInputError(`secret ${s.name} does not allow the ${p.headers[0]} header, which carries ${p.env}`, 'secret_wrong_header', 409);
    }
    out[provider] = s.id;
  }
  return out;
}

export async function listProfiles(orgId: string): Promise<ProfileRow[]> {
  return dbGlobal.select().from(agentProfiles)
    .where(and(eq(agentProfiles.orgId, orgId), isNull(agentProfiles.deletedAt)))
    .orderBy(asc(agentProfiles.createdAt));
}

/** A live profile by id or name, or null. */
export async function findProfile(orgId: string, ref: string): Promise<ProfileRow | null> {
  const [row] = await dbGlobal.select().from(agentProfiles).where(and(
    eq(agentProfiles.orgId, orgId), isNull(agentProfiles.deletedAt),
    isProfileId(ref) ? eq(agentProfiles.id, ref) : eq(agentProfiles.name, ref),
  )).limit(1);
  return row ?? null;
}

export async function createProfile(orgId: string, userId: string | null, body: Record<string, unknown>): Promise<ProfileRow> {
  const name = parseName(body.name);
  const defaultAgent = parseDefaultAgent(body.default_agent);
  const agents = parseAgents(body.agents);
  const providerSettings = parseProviderSettings(body.provider_settings);
  const keys = await resolveKeys(orgId, body.keys, {}, providerSettings);
  return dbGlobal.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`agent-profile:${orgId}`}))`);
    const live = await tx.select({ id: agentProfiles.id }).from(agentProfiles)
      .where(and(eq(agentProfiles.orgId, orgId), isNull(agentProfiles.deletedAt)));
    if (live.length >= MAX_PROFILES_PER_ORG) {
      throw new SecretInputError(`this organization has ${live.length} profiles, the most it may hold`, 'profile_limit', 409);
    }
    // The first profile is the default; after that, only when asked.
    const isDefault = live.length === 0 || body.is_default === true;
    if (isDefault && live.length) {
      await tx.update(agentProfiles).set({ isDefault: false })
        .where(and(eq(agentProfiles.orgId, orgId), eq(agentProfiles.isDefault, true)));
    }
    const [row] = await tx.insert(agentProfiles).values({
      id: `apf_${ulid()}`, orgId, name, isDefault, defaultAgent, keys, agents, providerSettings, createdBy: userId,
    }).returning();
    return row!;
  });
}

export async function updateProfile(orgId: string, current: ProfileRow, body: Record<string, unknown>): Promise<ProfileRow> {
  const set: Partial<typeof agentProfiles.$inferInsert> = { updatedAt: new Date() };
  if (body.name !== undefined) set.name = parseName(body.name);
  if (body.default_agent !== undefined) set.defaultAgent = parseDefaultAgent(body.default_agent);
  // Agents merge per agent, so the dashboard can save one card without resending the rest.
  if (body.agents !== undefined) set.agents = { ...current.agents, ...parseAgents(body.agents) };
  const changed = parseProviderSettings(body.provider_settings);
  const providerSettings = { ...current.providerSettings, ...changed };
  if (body.provider_settings !== undefined) {
    set.providerSettings = providerSettings;
    // A new region is a new host: a key the profile already holds must reach it too.
    const live = await secretsNamed(orgId, [current]);
    const held = Object.fromEntries(Object.entries(current.keys).filter(([p, id]) => p in changed && live.has(id)));
    await resolveKeys(orgId, { ...held, ...(body.keys as object | undefined) }, {}, providerSettings);
  }
  if (body.keys !== undefined) set.keys = await resolveKeys(orgId, body.keys, current.keys, providerSettings);
  return dbGlobal.transaction(async (tx) => {
    if (body.is_default === true) {
      await tx.update(agentProfiles).set({ isDefault: false })
        .where(and(eq(agentProfiles.orgId, orgId), eq(agentProfiles.isDefault, true), ne(agentProfiles.id, current.id)));
      set.isDefault = true;
    }
    const [row] = await tx.update(agentProfiles).set(set)
      .where(and(eq(agentProfiles.id, current.id), isNull(agentProfiles.deletedAt))).returning();
    if (!row) throw new SecretInputError('profile not found', 'not_found', 404);
    return row;
  });
}

/** Deletes the profile, never its secrets. If it was the default, the oldest remaining one becomes the default. */
export async function deleteProfile(orgId: string, current: ProfileRow): Promise<void> {
  await dbGlobal.transaction(async (tx) => {
    // DESTROY(agent-profile-delete): agent_profiles, not sandboxes.
    await tx.update(agentProfiles).set({ deletedAt: new Date(), isDefault: false }).where(eq(agentProfiles.id, current.id));
    if (!current.isDefault) return;
    const [next] = await tx.select({ id: agentProfiles.id }).from(agentProfiles)
      .where(and(eq(agentProfiles.orgId, orgId), isNull(agentProfiles.deletedAt)))
      .orderBy(asc(agentProfiles.createdAt)).limit(1);
    if (next) await tx.update(agentProfiles).set({ isDefault: true }).where(eq(agentProfiles.id, next.id));
  });
}

/** The live secrets a set of profiles names, by id: the dashboard shows each key's name, and a deleted one as missing. */
export async function secretsNamed(orgId: string, rows: ProfileRow[]): Promise<Map<string, { id: string; name: string }>> {
  const ids = [...new Set(rows.flatMap((r) => Object.values(r.keys)))];
  if (!ids.length) return new Map();
  const live = await dbGlobal.select({ id: orgSecrets.id, name: orgSecrets.name }).from(orgSecrets)
    .where(and(eq(orgSecrets.orgId, orgId), isNull(orgSecrets.deletedAt), inArray(orgSecrets.id, ids)));
  return new Map(live.map((s) => [s.id, s]));
}

export function publicProfile(r: ProfileRow, secrets: Map<string, { id: string; name: string }>): Record<string, unknown> {
  const keys: Record<string, { secret_id: string; secret_name: string | null; env: string }> = {};
  for (const [provider, id] of Object.entries(r.keys)) {
    keys[provider] = { secret_id: id, secret_name: secrets.get(id)?.name ?? null, env: providerById(provider)?.env ?? '' };
  }
  return {
    id: r.id, name: r.name, is_default: r.isDefault, default_agent: r.defaultAgent,
    keys, agents: r.agents, provider_settings: r.providerSettings,
    created_at: r.createdAt.toISOString(), updated_at: r.updatedAt.toISOString(),
  };
}

/**
 * What `profile` adds to a create: its keys as `secrets:` entries and its settings
 * as env (expand.ts). A key whose secret was deleted since is left out, as the
 * dashboard shows it.
 */
export async function expandForCreate(orgId: string, ref: string): Promise<{
  profile: ProfileRow; secrets: { secret: string; alias: string }[]; env: Record<string, string>;
}> {
  const profile = await findProfile(orgId, ref);
  if (!profile) throw new SecretInputError(`no agent profile ${JSON.stringify(ref)} in this organization`, 'profile_not_found', 404);
  const live = await secretsNamed(orgId, [profile]);
  const keys = Object.fromEntries(Object.entries(profile.keys).filter(([, id]) => live.has(id)));
  return { profile, ...expandProfile({ ...profile, keys }) };
}
