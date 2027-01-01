// A Mastra model that plays a fixed script of tool calls, then answers with every
// tool result it saw. Lets an Agent drive the workspace tools with no LLM key.
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';

export type ToolStep = { tool: string; input: (ctx: { lastResult: string }) => Record<string, unknown> };

/** A model that plays a fixed script of tool calls, then summarizes the tool results it saw. */
export function scriptedModel(steps: ToolStep[], seen: { prompts: unknown[] }) {
  let call = 0;
  const lastToolResult = (prompt: Array<{ role: string; content: unknown }>) => {
    for (let i = prompt.length - 1; i >= 0; i--) {
      const m = prompt[i]!;
      if (m.role !== 'tool' || !Array.isArray(m.content)) continue;
      const part = m.content.at(-1) as { output?: { value?: unknown } };
      const v = part?.output?.value;
      return typeof v === 'string' ? v : JSON.stringify(v);
    }
    return '';
  };
  const allToolResults = (prompt: Array<{ role: string; content: unknown }>) => prompt
    .filter((m) => m.role === 'tool' && Array.isArray(m.content))
    .flatMap((m) => (m.content as Array<{ toolName: string; output?: { value?: unknown } }>).map((p) => `${p.toolName} => ${typeof p.output?.value === 'string' ? p.output.value : JSON.stringify(p.output?.value)}`));
  const usage = { inputTokens: 10, outputTokens: 10, totalTokens: 20 };
  const next = (prompt: Array<{ role: string; content: unknown }>) => {
    seen.prompts.push(prompt);
    const step = steps[call++];
    if (step) return { toolCallId: `call-${call}`, toolName: step.tool, input: JSON.stringify(step.input({ lastResult: lastToolResult(prompt) })) };
    return { text: `Done. Tool results:\n${allToolResults(prompt).join('\n')}` };
  };
  return new MastraLanguageModelV2Mock({
    modelId: 'scripted',
    // agent.generate() calls doGenerate, agent.stream() doStream: both play the same script.
    doGenerate: async (options) => {
      const r = next(options.prompt as unknown as Array<{ role: string; content: unknown }>);
      const content = 'text' in r ? [{ type: 'text' as const, text: r.text! }] : [{ type: 'tool-call' as const, ...r }];
      return {
        content, finishReason: 'text' in r ? 'stop' : 'tool-calls', usage, warnings: [],
        request: {}, response: { id: `r${call}`, modelId: 'scripted', timestamp: new Date(0) },
      } as never;
    },
    doStream: async (options) => {
      const r = next(options.prompt as unknown as Array<{ role: string; content: unknown }>);
      const parts: unknown[] = [{ type: 'stream-start', warnings: [] }, { type: 'response-metadata', id: `r${call}`, modelId: 'scripted', timestamp: new Date(0) }];
      if ('text' in r) parts.push({ type: 'text-start', id: 't1' }, { type: 'text-delta', id: 't1', delta: r.text }, { type: 'text-end', id: 't1' }, { type: 'finish', finishReason: 'stop', usage });
      else parts.push({ type: 'tool-call', ...r }, { type: 'finish', finishReason: 'tool-calls', usage });
      return { stream: new ReadableStream({ start(c) { for (const p of parts) c.enqueue(p as never); c.close(); } }) };
    },
  });
}
