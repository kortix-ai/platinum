/**
 * Memory tool for the Platinum workspace.
 * Stub — replace with the full implementation from the company repo's
 * `.kortix/opencode/tools/memory.ts` when needed.
 */

export default {
  name: "memory",
  description: "Persistent project memory for the Platinum workspace.",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string" },
      key: { type: "string" },
      value: { type: "string" },
    },
    required: ["action", "key"],
  },
  async execute({ action, key, value }: { action: string; key: string; value?: string }) {
    return `memory: ${action} on ${key} — stub`;
  },
};