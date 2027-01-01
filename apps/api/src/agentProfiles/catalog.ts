// What a profile can hold: the coding agents it configures and the providers
// whose keys they use. Served to the dashboard by GET /v1/secrets/profiles/catalog,
// so this file is the one list of both.
//
// A provider's key is stored as a placeholder-mode org secret: the sandbox's env
// holds `pt_secret_…` under `env`, the agent sends it as it would a real key, and
// the egress proxy swaps in the real one for requests to `host` only.

import { CLAUDE_CODE_VIA, MORE_PROVIDERS } from './moreProviders';

export type Provider = {
  id: string;
  label: string;
  env: string;
  /** The API host the key is for. `{region}` stands for the provider's region setting (expand.ts). */
  host: string;
  keyUrl: string;
  /** Other hosts the same key is sent to. */
  moreHosts?: string[];
  /** Headers the key travels in, when they are not a placeholder secret's default ones. The first is required. */
  headers?: string[];
  /** Other env names agents read the same key from; each gets its own placeholder. */
  aliases?: string[];
  /** Plain env set wherever the key is. */
  extraEnv?: Record<string, string>;
  /** The provider's region: profile setting `provider_settings.<id>.region`, emitted as `env`. */
  region?: { env: string; default: string; options: string[] };
  /** The key is no use unless it may go to every host, not just the API one. */
  needsEveryHost?: boolean;
  /** Connected by signing in (agentProfiles/chatgpt/), not by pasting a key. */
  signIn?: 'chatgpt';
};

/** How an agent that talks to one provider at a time, through env, is pointed at this one. */
export type AgentVia = {
  /** The env var the agent reads this provider's key from, when it is not the provider's own. */
  keyEnv?: string;
  env?: Record<string, string>;
  /** Providers whose key is left out while this one is in use, because `env` would misdirect it. */
  excludes?: string[];
  /** Model ids to suggest, and the one used when the profile names none. */
  models?: string[];
  defaultModel?: string;
  /** Env vars that also take the model, for an endpoint that knows none of the agent's own model names. */
  moreModelEnv?: string[];
};

export type Agent = {
  id: string;
  label: string;
  providers: string[];
  models: string[];
  /** Env var the agent reads its model from, when it has one. */
  modelEnv?: string;
  /** Set for an agent whose provider is chosen by env: what each provider needs beyond its own key. */
  via?: Record<string, AgentVia>;
};

export const PROVIDERS: readonly Provider[] = [
  { id: 'anthropic', label: 'Anthropic API key', env: 'ANTHROPIC_API_KEY', host: 'api.anthropic.com', keyUrl: 'https://console.anthropic.com/settings/keys' },
  { id: 'openai', label: 'OpenAI API key', env: 'OPENAI_API_KEY', host: 'api.openai.com', keyUrl: 'https://platform.openai.com/api-keys' },
  { id: 'deepseek', label: 'DeepSeek API key', env: 'DEEPSEEK_API_KEY', host: 'api.deepseek.com', keyUrl: 'https://platform.deepseek.com/api_keys' },
  // chatgpt.com serves every workspace but the US-residency ones, which Codex is sent to us.chatgpt.com for.
  { id: 'chatgpt', label: 'ChatGPT plan', env: 'CHATGPT_PLAN_TOKEN', host: 'chatgpt.com', moreHosts: ['us.chatgpt.com'], needsEveryHost: true, keyUrl: 'https://chatgpt.com', signIn: 'chatgpt' },
  // A personal access token (at-…). Codex asks auth.openai.com whose it is before it uses it.
  { id: 'chatgpt-token', label: 'ChatGPT access token', env: 'CHATGPT_ACCESS_TOKEN', host: 'chatgpt.com', moreHosts: ['us.chatgpt.com', 'auth.openai.com'], needsEveryHost: true, keyUrl: 'https://learn.chatgpt.com/docs/enterprise/access-tokens' },
  { id: 'openrouter', label: 'OpenRouter API key', env: 'OPENROUTER_API_KEY', host: 'openrouter.ai', keyUrl: 'https://openrouter.ai/settings/keys' },
  ...MORE_PROVIDERS,
];

export const AGENTS: readonly Agent[] = [
  {
    id: 'claude-code', label: 'Claude Code', providers: ['anthropic', ...Object.keys(CLAUDE_CODE_VIA)], modelEnv: 'ANTHROPIC_MODEL', via: CLAUDE_CODE_VIA,
    models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'],
  },
  // `codex exec` reads a key from CODEX_API_KEY only; OPENAI_API_KEY alone leaves it "Not logged in" (codex-rs/login
  // auth/manager.rs load_auth). The interactive TUI reads neither and asks for a login.
  // On a ChatGPT login it gets no CODEX_API_KEY: that variable wins over the login file.
  { id: 'codex', label: 'Codex', providers: ['openai', 'chatgpt', 'chatgpt-token'], models: [], via: { openai: { keyEnv: 'CODEX_API_KEY' } } },
  { id: 'opencode', label: 'OpenCode', providers: ['anthropic', 'openai', 'deepseek', 'openrouter', ...MORE_PROVIDERS.map((p) => p.id), 'chatgpt'], models: [] },
  { id: 'pi', label: 'PI', providers: ['anthropic', 'openai', 'deepseek', 'openrouter', ...MORE_PROVIDERS.map((p) => p.id)], models: [] },
];

export const providerById = (id: string): Provider | undefined => PROVIDERS.find((p) => p.id === id);
/** The providers behind flags.chatgpt_sign_in (config.ts chatgptSignInEnabled). */
export const isChatgptProvider = (id: string): boolean => id === 'chatgpt' || id === 'chatgpt-token';
export const agentById = (id: string): Agent | undefined => AGENTS.find((a) => a.id === id);
