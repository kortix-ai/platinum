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
import { exhaustedSecrets } from '../orgSecrets/keyFailover';
import { SecretInputError } from '../api/secrets';
import { agentProfiles, type ProfileAgents, type ProfileKeys, type ProfileProviderSettings } from './schema';
import { AGENTS, agentById, isChatgptProvider, providerById } from './catalog';
import { assertFitsSandbox, expandProfile, keyIds, onlyKeys, parseProviderSettings, providerHosts, usingProvider, type AttachEntry } from './expand';
import { chatgptSignInEnabled } from '../config';
import { loginOfSecret } from './chatgpt/service';
import type { ChatgptDelivery } from './chatgpt/files';

export type ProfileRow = typeof agentProfiles.$inferSelect;

/** Live profiles one org may hold. */
export const MAX_PROFILES_PER_ORG = 100;
/** Keys one provider may have in a profile. */
export const MAX_KEYS_PER_PROVIDER = 5;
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
 * `keys`: {provider: secret id or name, or a list of them in the order they are
 * used}, null or [] removes one. A list replaces the whole list. Each secret must be a
 * live placeholder-mode secret of this org whose allow list reaches the
 * provider's API host; otherwise attaching it would arm nothing the agent uses.
 */
export async function resolveKeys(
  orgId: string, raw: unknown, base: ProfileKeys = {}, settings: ProfileProviderSettings = {},
): Promise<ProfileKeys> {
  if (raw === undefined) return base;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new SecretInputError('keys must be an object keyed by provider');
  const out: ProfileKeys = { ...base };
  const wanted: [string, string[]][] = [];
  for (const [provider, ref] of Object.entries(raw as Record<string, unknown>)) {
    if (!providerById(provider)) throw new SecretInputError(`unknown provider ${JSON.stringify(provider)}`, 'invalid_provider');
    const list = ref === null ? [] : Array.isArray(ref) ? ref : [ref];
    if (!list.length) { delete out[provider]; continue; }
    if (!list.every((r): r is string => typeof r === 'string' && r !== '')) {
      throw new SecretInputError(`keys.${provider} must be a secret id or name, or a list of them`);
    }
    if (list.length > MAX_KEYS_PER_PROVIDER) {
      throw new SecretInputError(`keys.${provider} may hold at most ${MAX_KEYS_PER_PROVIDER} keys`, 'key_limit');
    }
    if (isChatgptProvider(provider)) {
      if (!chatgptSignInEnabled(orgId)) {
        throw new SecretInputError('ChatGPT sign-in is not available for this organization', 'chatgpt_sign_in_off', 403);
      }
      // The login file in the sandbox names one account, so another account's token cannot stand in for it.
      if (list.length > 1) throw new SecretInputError(`keys.${provider} holds one login, not a list`, 'key_limit');
    }
    wanted.push([provider, list]);
  }
  if (!wanted.length) return out;
  const refs = wanted.flatMap(([, r]) => r);
  const rows = await dbGlobal.select().from(orgSecrets).where(and(
    eq(orgSecrets.orgId, orgId), isNull(orgSecrets.deletedAt),
    sql`(${inArray(orgSecrets.id, refs)} or ${inArray(orgSecrets.name, refs)})`,
  ));
  for (const [provider, list] of wanted) {
    const p = providerById(provider)!;
    const hosts = providerHosts(p, settings).slice(0, p.needsEveryHost ? undefined : 1);
    const ids = list.map((ref) => {
      const s = rows.find((r) => r.id === ref || r.name === ref);
      if (!s) throw new SecretInputError(`no secret ${JSON.stringify(ref)} in this organization`, 'secret_not_found', 404);
      if (s.mode !== 'placeholder') {
        throw new SecretInputError(`secret ${s.name} must be in placeholder mode to act as ${p.env}`, 'secret_wrong_mode', 409);
      }
      const missing = hosts.filter((h) => !s.allow.includes(h));
      if (missing.length) {
        throw new SecretInputError(`secret ${s.name} does not allow ${missing.join(', ')}, the ${p.label.replace(/ API key$/, '')} API`, 'secret_wrong_host', 409);
      }
      if (p.headers && !s.headers.includes(p.headers[0]!)) {
        throw new SecretInputError(`secret ${s.name} does not allow the ${p.headers[0]} header, which carries ${p.env}`, 'secret_wrong_header', 409);
      }
      return s.id;
    });
    if (new Set(ids).size !== ids.length) throw new SecretInputError(`keys.${provider} names the same secret twice`, 'duplicate_secret');
    if (p.signIn && !await loginOfSecret(orgId, ids[0]!)) {
      throw new SecretInputError(`secret ${list[0]} is not a ChatGPT sign-in: sign in from the profile instead`, 'not_a_sign_in', 409);
    }
    // One key stays a plain id, as every profile stored it before lists.
    out[provider] = ids.length === 1 ? ids[0]! : ids;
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
  assertFitsSandbox({ keys, agents, providerSettings });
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
    const held = onlyKeys(current.keys, (id, p) => p in changed && live.has(id));
    await resolveKeys(orgId, { ...held, ...(body.keys as object | undefined) }, {}, providerSettings);
  }
  if (body.keys !== undefined) set.keys = await resolveKeys(orgId, body.keys, current.keys, providerSettings);
  if (set.keys || set.agents) assertFitsSandbox({ keys: set.keys ?? current.keys, agents: set.agents ?? current.agents, providerSettings });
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

type NamedSecret = { id: string; name: string; exhaustedUntil?: Date };

/** The live secrets a set of profiles names, by id: the dashboard shows each key's name, and a deleted one as missing. */
export async function secretsNamed(orgId: string, rows: ProfileRow[]): Promise<Map<string, NamedSecret>> {
  const ids = [...new Set(rows.flatMap((r) => Object.values(r.keys).flatMap(keyIds)))];
  if (!ids.length) return new Map();
  const live = await dbGlobal.select({ id: orgSecrets.id, name: orgSecrets.name }).from(orgSecrets)
    .where(and(eq(orgSecrets.orgId, orgId), isNull(orgSecrets.deletedAt), inArray(orgSecrets.id, ids)));
  const out = await exhaustedSecrets(orgId, live.map((s) => s.id));
  return new Map(live.map((s) => [s.id, { ...s, exhaustedUntil: out.get(s.id) }]));
}

/**
 * `keys[provider]` names the first usable key, and `list` every key in order.
 * `active` marks the one sandboxes use now: the first that exists and was not
 * reported out of credit. None is active when all of them were.
 */
export function publicProfile(r: ProfileRow, secrets: Map<string, NamedSecret>): Record<string, unknown> {
  const keys: Record<string, unknown> = {};
  for (const [provider, stored] of Object.entries(r.keys)) {
    const ids = keyIds(stored);
    const first = ids.find((id) => secrets.has(id)) ?? ids[0]!;
    const active = ids.find((id) => secrets.has(id) && !secrets.get(id)!.exhaustedUntil);
    keys[provider] = {
      secret_id: first, secret_name: secrets.get(first)?.name ?? null, env: providerById(provider)?.env ?? '',
      list: ids.map((id) => ({
        secret_id: id, secret_name: secrets.get(id)?.name ?? null, active: id === active,
        exhausted_until: secrets.get(id)?.exhaustedUntil?.toISOString() ?? null,
      })),
    };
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
  profile: ProfileRow; secrets: AttachEntry[]; env: Record<string, string>; chatgpt: ChatgptDelivery[];
}> {
  const profile = await findProfile(orgId, ref);
  if (!profile) throw new SecretInputError(`no agent profile ${JSON.stringify(ref)} in this organization`, 'profile_not_found', 404);
  const live = await secretsNamed(orgId, [profile]);
  const keys = onlyKeys(profile.keys, (id, p) => live.has(id) && (!isChatgptProvider(p) || chatgptSignInEnabled(orgId)));
  // Codex and OpenCode read a ChatGPT login from a file, not from env: the create writes it (chatgpt/deliver.ts).
  const chatgpt: ChatgptDelivery[] = [];
  for (const id of ['codex', 'opencode'] as const) {
    const using = usingProvider(agentById(id)!, { keys, agents: profile.agents });
    if (!using || !isChatgptProvider(using)) continue;
    const alias = providerById(using)!.env;
    if (using === 'chatgpt-token') { chatgpt.push({ agent: id, env: alias, login: { kind: 'token' } }); continue; }
    const account = (await loginOfSecret(orgId, keyIds(keys.chatgpt!)[0]!))?.account;
    if (account) chatgpt.push({ agent: id, env: alias, login: { kind: 'plan', account } });
  }
  return { profile, ...expandProfile({ ...profile, keys }), chatgpt };
}
