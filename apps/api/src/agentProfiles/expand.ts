// What a profile's settings mean: the hosts a provider's key must reach, and the
// secrets and env a sandbox gets. Pure functions of the catalog and the row.

import { MAX_BINDINGS_PER_SANDBOX, SecretInputError } from '../api/secrets';
import { AGENTS, PROVIDERS, providerById, type Agent, type Provider } from './catalog';
import type { ProfileAgents, ProfileKeys, ProfileProviderSettings } from './schema';

/** A model id. A leading ~ and a trailing [1m] are how some providers name "latest" and the 1M-context variant. */
export const MODEL_RE = /^[A-Za-z0-9~][A-Za-z0-9._:/@-]{0,127}(\[1m\])?$/;

/** A provider's secret ids in order, whichever way they are stored. */
export const keyIds = (v: string | string[]): string[] => (Array.isArray(v) ? v : [v]);

/** The keys that pass, in order; a provider left with none is gone. */
export const onlyKeys = (keys: ProfileKeys, ok: (secretId: string, provider: string) => boolean): ProfileKeys =>
  Object.fromEntries(Object.entries(keys).map(([p, v]) => [p, keyIds(v).filter((id) => ok(id, p))]).filter(([, ids]) => ids!.length));

/** One `secrets:` entry of a create: a key under an env name, or a further key for one (orgSecrets/keyFailover.ts). */
export type AttachEntry = { secret: string; alias?: string; fallback_for?: string };
const attach = (alias: string, keys: string | string[]): AttachEntry[] =>
  keyIds(keys).map((secret, i) => (i === 0 ? { secret, alias } : { secret, fallback_for: alias }));

export const regionOf = (p: Provider, settings: ProfileProviderSettings): string | undefined =>
  p.region && (settings[p.id]?.region ?? p.region.default);

/** Every host the provider's key is sent to, the API host first, with the profile's region filled in. */
export const providerHosts = (p: Provider, settings: ProfileProviderSettings = {}): string[] =>
  [p.host, ...(p.moreHosts ?? [])].map((h) => h.replace('{region}', regionOf(p, settings) ?? ''));

/** The provider an agent uses, as the dashboard shows it: the chosen one, else the first in its list with a key. */
export function usingProvider(agent: Agent, { keys, agents }: { keys: ProfileKeys; agents: ProfileAgents }): string | undefined {
  const chosen = agents[agent.id]?.provider;
  return chosen && keys[chosen] ? chosen : agent.providers.find((id) => keys[id]);
}

/** `provider_settings`: {provider: {region}}. Only a provider that has regions takes one, and only one it lists. */
export function parseProviderSettings(raw: unknown): ProfileProviderSettings {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new SecretInputError('provider_settings must be an object keyed by provider');
  const out: ProfileProviderSettings = {};
  for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
    const p = providerById(id);
    if (!p) throw new SecretInputError(`unknown provider ${JSON.stringify(id)}`, 'invalid_provider');
    if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new SecretInputError(`provider_settings.${id} must be an object`);
    const unknown = Object.keys(v).find((k) => k !== 'region' || !p.region);
    if (unknown) throw new SecretInputError(`${p.id} has no setting ${JSON.stringify(unknown)}`, 'invalid_provider_setting');
    const { region } = v as { region?: unknown };
    if (region === undefined || region === null || region === '') { out[id] = {}; continue; }
    if (typeof region !== 'string' || !p.region!.options.includes(region)) {
      throw new SecretInputError(`provider_settings.${id}.region must be one of ${p.region!.options.join(', ')}`, 'invalid_region');
    }
    out[id] = { region };
  }
  return out;
}

/**
 * The secrets and env a profile puts in a sandbox. `keys` holds live secrets only.
 *
 * Every key goes in under its provider's env name (and aliases), a provider's
 * further keys as the first one's fallbacks under each name, so an agent that
 * can use several providers finds them all. An agent whose provider is picked by
 * env (`via`) is pointed at the one it uses.
 */
export function expandProfile(profile: { keys: ProfileKeys; agents: ProfileAgents; providerSettings: ProfileProviderSettings }): {
  secrets: AttachEntry[]; env: Record<string, string>;
} {
  const { keys, agents, providerSettings } = profile;
  const env: Record<string, string> = {};
  const agentSecrets: AttachEntry[] = [];
  const excluded = new Set<string>();

  for (const agent of AGENTS) {
    const using = usingProvider(agent, profile);
    const via = using ? agent.via?.[using] : undefined;
    const model = agents[agent.id]?.model ?? via?.defaultModel;
    if (agent.modelEnv && model) {
      for (const name of [agent.modelEnv, ...(via?.moreModelEnv ?? [])]) env[name] = model;
    }
    if (!via) continue;
    Object.assign(env, via.env);
    if (via.keyEnv) agentSecrets.push(...attach(via.keyEnv, keys[using!]!));
    for (const id of via.excludes ?? []) excluded.add(id);
  }

  const secrets: AttachEntry[] = [];
  for (const p of PROVIDERS) {
    const held = keys[p.id];
    if (!held || excluded.has(p.id)) continue;
    for (const alias of [p.env, ...(p.aliases ?? [])]) secrets.push(...attach(alias, held));
    Object.assign(env, p.extraEnv);
    if (p.region) env[p.region.env] = regionOf(p, providerSettings)!;
  }
  return { secrets: [...secrets, ...agentSecrets], env };
}

/** Every key takes a slot of the sandbox per env name it goes under, so the count is of what a create would attach. */
export function assertFitsSandbox(p: Parameters<typeof expandProfile>[0]): void {
  const n = expandProfile(p).secrets.length;
  if (n > MAX_BINDINGS_PER_SANDBOX) {
    throw new SecretInputError(`this profile would attach ${n} secrets to a sandbox, which can carry ${MAX_BINDINGS_PER_SANDBOX}: remove a key`, 'key_limit');
  }
}
