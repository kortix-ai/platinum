'use client';

import { useEffect } from 'react';
import { API_ORIGIN, SITE_ORIGIN } from '@/lib/site';

type WebMcpTool = {
  name: string;
  title?: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; untrustedContentHint?: boolean };
  execute: (input: Record<string, unknown>) => Promise<unknown>;
};

type ModelContext = {
  registerTool?: (tool: WebMcpTool, options?: { signal?: AbortSignal }) => Promise<void> | void;
  provideContext?: (context: { tools: WebMcpTool[] }, options?: { signal?: AbortSignal }) => Promise<void> | void;
};

declare global {
  interface Navigator { modelContext?: ModelContext }
  interface Document { modelContext?: ModelContext }
}

const pages = {
  dashboard: '/dashboard',
  signup: '/dashboard#signup',
  docs: '/docs',
  quickstart: '/docs/quickstart',
  api_reference: '/docs/api',
  status: '/status',
} as const;

const tools: WebMcpTool[] = [
  {
    name: 'get_platinum_agent_resources',
    title: 'Get Platinum agent resources',
    description: 'Return canonical Platinum documentation, OpenAPI, MCP, skill, authentication, and status URLs.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
    execute: async () => ({
      product: 'Platinum',
      description: 'Hardware-isolated microVM sandboxes for AI agents.',
      resources: {
        docs: `${SITE_ORIGIN}/docs`,
        openapi: `${API_ORIGIN}/openapi.json`,
        apiCatalog: `${SITE_ORIGIN}/.well-known/api-catalog`,
        mcpServerCard: `${SITE_ORIGIN}/.well-known/mcp/server-card.json`,
        agentSkill: `${SITE_ORIGIN}/.well-known/agent-skills/platinum/SKILL.md`,
        authentication: `${SITE_ORIGIN}/auth.md`,
        status: `${API_ORIGIN}/status.json`,
      },
    }),
  },
  {
    name: 'open_platinum_page',
    title: 'Open a Platinum page',
    description: 'Navigate this tab to a canonical Platinum product, documentation, API, or status page.',
    inputSchema: {
      type: 'object',
      properties: {
        page: {
          type: 'string',
          enum: Object.keys(pages),
          description: 'The Platinum page to open.',
        },
      },
      required: ['page'],
      additionalProperties: false,
    },
    execute: async ({ page }) => {
      if (typeof page !== 'string' || !(page in pages)) throw new Error('Unknown Platinum page.');
      const target = pages[page as keyof typeof pages];
      window.location.assign(target);
      return { navigatedTo: new URL(target, window.location.origin).href };
    },
  },
];

export default function WebMcpTools() {
  useEffect(() => {
    const controller = new AbortController();
    const contexts = [document.modelContext, navigator.modelContext]
      .filter((context): context is ModelContext => !!context)
      .filter((context, index, all) => all.indexOf(context) === index);

    for (const context of contexts) {
      if (context.registerTool) {
        for (const tool of tools) {
          Promise.resolve(context.registerTool(tool, { signal: controller.signal })).catch(() => {
            // Browsers may reject duplicate registration during development HMR.
          });
        }
      } else if (context.provideContext) {
        // Backward compatibility for early WebMCP prototypes and scanners that
        // implemented navigator.modelContext.provideContext() before the
        // registerTool() API stabilized.
        Promise.resolve(context.provideContext({ tools }, { signal: controller.signal })).catch(() => {});
      }
    }

    return () => controller.abort();
  }, []);

  return null;
}
