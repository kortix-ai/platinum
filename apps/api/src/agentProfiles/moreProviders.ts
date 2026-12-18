// The providers beyond the first four, and how Claude Code is pointed at each one
// that it can use. Data only; expand.ts turns it into a sandbox's secrets and env.
//
// Codex is not here: it takes a provider other than OpenAI only from config.toml
// (`model_providers`), and no env var selects one. Google Vertex AI is not either:
// it wants short-lived OAuth tokens minted from a service account, not one key in a
// header, so there is nothing for the egress proxy to swap.

import type { AgentVia, Provider } from './catalog';

export const MORE_PROVIDERS: readonly Provider[] = [
  {
    id: 'amazon-bedrock', label: 'Amazon Bedrock API key', env: 'AWS_BEARER_TOKEN_BEDROCK',
    host: 'bedrock-runtime.{region}.amazonaws.com',
    // Claude Code lists the account's inference profiles here to pick its default models.
    moreHosts: ['bedrock.{region}.amazonaws.com'],
    keyUrl: 'https://console.aws.amazon.com/bedrock/home#/api-keys',
    // pi's AWS client opens HTTP/2 unless told not to; the egress proxy serves credentialed hosts over HTTP/1.1.
    extraEnv: { AWS_BEDROCK_FORCE_HTTP1: '1' },
    region: {
      env: 'AWS_REGION', default: 'us-east-1',
      options: [
        'us-east-1', 'us-east-2', 'us-west-2', 'ca-central-1', 'sa-east-1',
        'eu-central-1', 'eu-central-2', 'eu-north-1', 'eu-south-1', 'eu-south-2', 'eu-west-1', 'eu-west-2', 'eu-west-3',
        'ap-northeast-1', 'ap-northeast-2', 'ap-northeast-3', 'ap-south-1', 'ap-south-2', 'ap-southeast-1', 'ap-southeast-2',
        'us-gov-east-1', 'us-gov-west-1',
      ],
    },
  },
  {
    id: 'google', label: 'Google Gemini API key', env: 'GEMINI_API_KEY', host: 'generativelanguage.googleapis.com',
    keyUrl: 'https://aistudio.google.com/apikey',
    // Gemini's own API takes x-goog-api-key; its OpenAI-compatible one, on the same host, takes a bearer.
    headers: ['x-goog-api-key', 'authorization'],
    aliases: ['GOOGLE_GENERATIVE_AI_API_KEY'], // OpenCode
  },
  { id: 'xai', label: 'xAI API key', env: 'XAI_API_KEY', host: 'api.x.ai', keyUrl: 'https://console.x.ai' },
  { id: 'groq', label: 'Groq API key', env: 'GROQ_API_KEY', host: 'api.groq.com', keyUrl: 'https://console.groq.com/keys' },
  { id: 'mistral', label: 'Mistral API key', env: 'MISTRAL_API_KEY', host: 'api.mistral.ai', keyUrl: 'https://console.mistral.ai/api-keys' },
  { id: 'moonshotai', label: 'Kimi API key', env: 'MOONSHOT_API_KEY', host: 'api.moonshot.ai', keyUrl: 'https://platform.kimi.ai/console/api-keys' },
  {
    id: 'zai', label: 'Z.ai API key', env: 'ZAI_API_KEY', host: 'api.z.ai', keyUrl: 'https://z.ai/manage-apikey/apikey-list',
    aliases: ['ZHIPU_API_KEY'], // OpenCode
  },
];

/**
 * An Anthropic-compatible endpoint. Claude Code sends ANTHROPIC_AUTH_TOKEN there as a
 * bearer. ANTHROPIC_API_KEY has to stay out: Claude Code would send it along as
 * x-api-key, and OpenCode, which reads ANTHROPIC_BASE_URL too, would send it there.
 */
const compatible = (baseUrl: string, more: Partial<AgentVia>): AgentVia => ({
  keyEnv: 'ANTHROPIC_AUTH_TOKEN', env: { ANTHROPIC_BASE_URL: baseUrl }, excludes: ['anthropic'], ...more,
});

export const CLAUDE_CODE_VIA: Readonly<Record<string, AgentVia>> = {
  'amazon-bedrock': {
    env: { CLAUDE_CODE_USE_BEDROCK: '1' },
    models: ['global.anthropic.claude-opus-5-5', 'global.anthropic.claude-sonnet-5-5', 'global.anthropic.claude-haiku-5-5'],
  },
  openrouter: compatible('https://openrouter.ai/api', {
    models: ['anthropic/claude-opus-5.5', 'anthropic/claude-sonnet-5.5', 'anthropic/claude-haiku-5.5'],
  }),
  deepseek: compatible('https://api.deepseek.com/anthropic', { models: ['deepseek-v4-pro', 'deepseek-flash'] }),
  zai: compatible('https://api.z.ai/api/anthropic', { models: ['glm-5.4[1m]', 'glm-5.4', 'glm-5.3-flash'] }),
  // Kimi maps none of Claude Code's own model names, so every tier is given one of its models.
  moonshotai: compatible('https://api.moonshot.ai/anthropic', {
    models: ['kimi-k3[1m]', 'kimi-k3', 'kimi-k3.1-pro'], defaultModel: 'kimi-k3[1m]',
    moreModelEnv: [
      'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
      'ANTHROPIC_DEFAULT_FABLE_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL',
    ],
  }),
};
