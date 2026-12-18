// What a profile can hold: the coding agents it configures and the providers
// whose keys they use. Served to the dashboard by GET /v1/secrets/profiles/catalog,
// so this file is the one list of both.
//
// A provider's key is stored as a placeholder-mode org secret: the sandbox's env
// holds `pt_secret_…` under `env`, the agent sends it as it would a real key, and
// the egress proxy swaps in the real one for requests to `host` only.

export type Provider = {
  id: string;
  label: string;
  env: string;
  host: string;
  keyUrl: string;
};

export type Agent = {
  id: string;
  label: string;
  providers: string[];
  models: string[];
  /** Env var the agent reads its model from, when it has one. */
  modelEnv?: string;
};

export const PROVIDERS: readonly Provider[] = [
  { id: 'anthropic', label: 'Anthropic API key', env: 'ANTHROPIC_API_KEY', host: 'api.anthropic.com', keyUrl: 'https://console.anthropic.com/settings/keys' },
  { id: 'openai', label: 'OpenAI API key', env: 'OPENAI_API_KEY', host: 'api.openai.com', keyUrl: 'https://platform.openai.com/api-keys' },
  { id: 'deepseek', label: 'DeepSeek API key', env: 'DEEPSEEK_API_KEY', host: 'api.deepseek.com', keyUrl: 'https://platform.deepseek.com/api_keys' },
  { id: 'openrouter', label: 'OpenRouter API key', env: 'OPENROUTER_API_KEY', host: 'openrouter.ai', keyUrl: 'https://openrouter.ai/settings/keys' },
];

export const AGENTS: readonly Agent[] = [
  {
    id: 'claude-code', label: 'Claude Code', providers: ['anthropic'], modelEnv: 'ANTHROPIC_MODEL',
    models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'],
  },
  { id: 'codex', label: 'Codex', providers: ['openai'], models: [] },
  { id: 'opencode', label: 'OpenCode', providers: ['anthropic', 'openai', 'deepseek', 'openrouter'], models: [] },
  { id: 'pi', label: 'PI', providers: ['anthropic', 'openai', 'deepseek', 'openrouter'], models: [] },
];

export const providerById = (id: string): Provider | undefined => PROVIDERS.find((p) => p.id === id);
export const agentById = (id: string): Agent | undefined => AGENTS.find((a) => a.id === id);
