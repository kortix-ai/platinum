// What a profile's settings mean: the hosts a provider's key must reach, and the
// secrets and env a sandbox gets. Pure functions of the catalog and the row.

import { SecretInputError } from '../api/secrets';
import { AGENTS, PROVIDERS, providerById, type Provider } from './catalog';
import type { ProfileAgents, ProfileKeys, ProfileProviderSettings } from './schema';

export const regionOf = (p: Provider, settings: ProfileProviderSettings): string | undefined =>
  p.region && (settings[p.id]?.region ?? p.region.default);

/** The provider's API host, with the profile's region filled in. */
export const hostOf = (p: Provider, settings: ProfileProviderSettings): string =>
  p.host.replace('{region}', regionOf(p, settings) ?? '');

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
 * Every key goes in under its provider's env name (and aliases), so an agent that
 * can use several providers finds them all. An agent whose provider is picked by
 * env (`via`) gets the one it is set to, else the first in its list with a key,
 * which is what the dashboard shows.
 */
export function expandProfile(profile: { keys: ProfileKeys; agents: ProfileAgents; providerSettings: ProfileProviderSettings }): {
  secrets: { secret: string; alias: string }[]; env: Record<string, string>;
} {
  const { keys, agents, providerSettings } = profile;
  const env: Record<string, string> = {};
  const agentSecrets: { secret: string; alias: string }[] = [];
  const excluded = new Set<string>();

  for (const agent of AGENTS) {
    const { provider, model: chosenModel } = agents[agent.id] ?? {};
    const using = provider && keys[provider] ? provider : agent.providers.find((id) => keys[id]);
    const via = using ? agent.via?.[using] : undefined;
    const model = chosenModel ?? via?.defaultModel;
    if (agent.modelEnv && model) {
      for (const name of [agent.modelEnv, ...(via?.moreModelEnv ?? [])]) env[name] = model;
    }
    if (!via) continue;
    Object.assign(env, via.env);
    if (via.keyEnv) agentSecrets.push({ secret: keys[using!]!, alias: via.keyEnv });
    for (const id of via.excludes ?? []) excluded.add(id);
  }

  const secrets: { secret: string; alias: string }[] = [];
  for (const p of PROVIDERS) {
    const secret = keys[p.id];
    if (!secret || excluded.has(p.id)) continue;
    for (const alias of [p.env, ...(p.aliases ?? [])]) secrets.push({ secret, alias });
    Object.assign(env, p.extraEnv);
    if (p.region) env[p.region.env] = regionOf(p, providerSettings)!;
  }
  return { secrets: [...secrets, ...agentSecrets], env };
}
