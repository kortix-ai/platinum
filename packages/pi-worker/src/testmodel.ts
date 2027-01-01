// A scripted model for tests and end-to-end runs without a model account. It
// is PI's own faux provider with a rule set instead of a fixed script, so any
// number of turns behave predictably:
//
//   /bash <command>        call bash with the command
//   /tool <name> <json>    call any tool with JSON arguments
//   /think <text>          reply with a thinking block, then the text
//   /sleep <ms>            wait (honouring abort), then reply "slept"
//   anything else          reply "echo: <text>"
//
// After a tool result it replies "done: <first line of the result>". The worker
// registers it only when PI_WORKER_TEST_MODEL=1, as provider `platinum-test`.

import { fauxAssistantMessage, fauxProvider, fauxText, fauxThinking, fauxToolCall, type Message } from '@earendil-works/pi-ai';

export const TEST_PROVIDER = 'platinum-test';
export const TEST_MODEL = 'scripted';

export function createTestModel() {
  const faux = fauxProvider({ provider: TEST_PROVIDER, models: [{ id: TEST_MODEL, contextWindow: 200_000, maxTokens: 8192 }] });
  const respond = async (context: { messages: Message[] }, options: { signal?: AbortSignal } | undefined) => {
    const last = context.messages[context.messages.length - 1];
    if (last?.role === 'toolResult') {
      const first = last.content.map((c) => (c.type === 'text' ? c.text : '')).join('').split('\n')[0] ?? '';
      return fauxAssistantMessage(`done: ${first}`);
    }
    const text = last?.role === 'user'
      ? (typeof last.content === 'string' ? last.content : last.content.map((c) => (c.type === 'text' ? c.text : '[image]')).join(' '))
      : '';
    let m: RegExpMatchArray | null;
    if ((m = text.match(/^\/bash ([\s\S]+)$/))) {
      return fauxAssistantMessage([fauxToolCall('bash', { command: m[1] })], { stopReason: 'toolUse' });
    }
    if ((m = text.match(/^\/tool (\S+) ([\s\S]+)$/))) {
      return fauxAssistantMessage([fauxToolCall(m[1], JSON.parse(m[2]))], { stopReason: 'toolUse' });
    }
    if ((m = text.match(/^\/think ([\s\S]+)$/))) {
      return fauxAssistantMessage([fauxThinking('thinking about it'), fauxText(m[1])]);
    }
    if ((m = text.match(/^\/sleep (\d+)$/))) {
      await new Promise<void>((done, fail) => {
        if (options?.signal?.aborted) return fail(new Error('aborted'));
        const t = setTimeout(done, Number(m![1]));
        options?.signal?.addEventListener('abort', () => { clearTimeout(t); fail(new Error('aborted')); }, { once: true });
      });
      return fauxAssistantMessage('slept');
    }
    return fauxAssistantMessage(`echo: ${text}`);
  };
  // A rule set, not a script: each step queues the next before it answers.
  const step = (context: any, options: any) => { faux.appendResponses([step]); return respond(context, options); };
  faux.setResponses([step]);
  return faux;
}
