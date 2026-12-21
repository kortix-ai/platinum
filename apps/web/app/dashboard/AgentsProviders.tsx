'use client';
// AGENTS, the provider half: marks, the hosts a key is for, and Bedrock's region.
// Everything about a provider comes from the catalog (apps/api/src/agentProfiles);
// only its mark lives here. Marks are lobehub/lobe-icons 1.107.0 (MIT) in
// public/landing/providers; a provider with none gets its initial.
import React from 'react';
import { Select } from '@/components/ui';

export type CatalogProvider = {
  id: string; label: string; env: string; host: string; keyUrl: string;
  moreHosts?: string[]; needsEveryHost?: boolean; headers?: string[]; signIn?: 'chatgpt';
  region?: { env: string; default: string; options: string[] };
};
export type CatalogVia = { excludes?: string[]; models?: string[]; defaultModel?: string };

const COLOR = {
  anthropic: '/landing/agents/claude.svg',
  'amazon-bedrock': '/landing/providers/amazon-bedrock.svg',
  google: '/landing/providers/google.svg',
  deepseek: '/landing/providers/deepseek.svg',
  mistral: '/landing/providers/mistral.svg',
} as Record<string, string>;
// One-colour marks, painted in the text colour so they show in both themes.
const MONO = {
  openai: '/landing/agents/openai.svg',
  chatgpt: '/landing/agents/openai.svg',
  'chatgpt-token': '/landing/agents/openai.svg',
  openrouter: '/landing/providers/openrouter.svg',
  xai: '/landing/providers/xai.svg',
  groq: '/landing/providers/groq.svg',
  moonshotai: '/landing/providers/moonshotai.svg',
  zai: '/landing/providers/zai.svg',
} as Record<string, string>;

export function ProviderLogo({ id, label, size = 16 }: { id: string; label: string; size?: number }) {
  if (COLOR[id]) return <img src={COLOR[id]} alt="" width={size} height={size} className="shrink-0" />;
  if (MONO[id]) {
    const mask = `url(${MONO[id]}) center / contain no-repeat`;
    return <span aria-hidden className="shrink-0 bg-zinc-200" style={{ width: size, height: size, mask, WebkitMask: mask }} />;
  }
  return (
    <span aria-hidden className="shrink-0 grid place-items-center rounded-[4px] bg-zinc-800 text-zinc-300 font-medium"
      style={{ width: size, height: size, fontSize: size * 0.55 }}>{label.charAt(0)}</span>
  );
}

export const regionOf = (p: CatalogProvider, profile: any): string | undefined =>
  p.region && (profile?.provider_settings?.[p.id]?.region ?? p.region.default);

/** Every host the provider's key is sent to, the API host first. */
export const hostsOf = (p: CatalogProvider, region?: string): string[] =>
  [p.host, ...(p.moreHosts ?? [])].map(h => h.replace('{region}', region ?? ''));

/** A stored secret that can act as this provider's key. */
export const fits = (s: any, p: CatalogProvider, region?: string): boolean =>
  s.mode === 'placeholder' && hostsOf(p, region).slice(0, p.needsEveryHost ? undefined : 1).every(h => (s.allow || []).includes(h))
  && (!p.headers || (s.headers || []).includes(p.headers[0]));

export function RegionSelect({ provider, value, onChange, disabled }: {
  provider: CatalogProvider; value?: string; onChange: (region: string) => void; disabled?: boolean;
}) {
  return (
    <Select aria-label={`${provider.label.replace(/ API key$/, '')} region`} value={value ?? ''} onValueChange={onChange} disabled={disabled}
      options={provider.region!.options.map(r => ({ value: r, label: r }))} />
  );
}

/** Moves a provider to another region: its keys are allowed to the new region's hosts first, then the profile is changed. */
export async function moveRegion(api: any, profile: any, p: CatalogProvider, region: string) {
  for (const key of (profile.keys?.[p.id]?.list ?? []).filter((k: any) => k.secret_name)) {
    const secret = await api.get(`/v1/secrets/${key.secret_id}`);
    const missing = hostsOf(p, region).filter(h => !(secret.allow || []).includes(h));
    if (missing.length) await api.patch(`/v1/secrets/${key.secret_id}`, { allow: [...(secret.allow || []), ...missing] });
  }
  await api.patch(`/v1/secrets/profiles/${profile.id}`, { provider_settings: { [p.id]: { region } } });
}
