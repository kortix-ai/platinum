import { isIP } from 'node:net';

const MAX_MESSAGES = 20;
const MAX_MESSAGE_CHARS = 4_000;
const MAX_TOTAL_CHARS = 20_000;

export type ChatMessage = { role: 'user' | 'assistant'; content: string };

export function normalizeChatMessages(input: unknown): ChatMessage[] {
  if (!Array.isArray(input) || input.length < 1 || input.length > MAX_MESSAGES) {
    throw new Error(`messages must contain 1-${MAX_MESSAGES} entries`);
  }
  let total = 0;
  const messages = input.map((raw: any) => {
    if (raw?.role !== 'user' && raw?.role !== 'assistant') throw new Error('message role must be user or assistant');
    const content = typeof raw.content === 'string'
      ? raw.content
      : Array.isArray(raw.parts)
        ? raw.parts.map((part: any) => typeof part?.text === 'string' ? part.text : '').join('')
        : '';
    if (!content || content.length > MAX_MESSAGE_CHARS) {
      throw new Error(`each message must contain 1-${MAX_MESSAGE_CHARS} characters`);
    }
    total += content.length;
    if (total > MAX_TOTAL_CHARS) throw new Error(`chat history exceeds ${MAX_TOTAL_CHARS} characters`);
    return { role: raw.role, content } as ChatMessage;
  });
  if (!messages.some((message) => message.role === 'user')) throw new Error('at least one user message is required');
  return messages;
}

export function trustedClientKey(req: Request, trustProxy: boolean): string {
  if (!trustProxy) return 'shared-untrusted-proxy';
  const raw = req.headers.get('x-vercel-forwarded-for')
    ?? req.headers.get('cf-connecting-ip')
    ?? req.headers.get('x-real-ip')
    ?? '';
  const candidate = raw.split(',')[0]?.trim() ?? '';
  return isIP(candidate) ? candidate : 'shared-invalid-proxy-ip';
}
