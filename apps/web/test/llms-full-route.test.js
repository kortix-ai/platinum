import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { createLLMCorpusStream } from '../lib/llm-corpus-stream';

const route = await readFile(new URL('../app/llms-full.txt/route.ts', import.meta.url), 'utf8');
const stream = await readFile(new URL('../lib/llm-corpus-stream.ts', import.meta.url), 'utf8');

test('full LLM corpus stays dynamic and streams every page without truncation', () => {
  expect(route).toContain("export const dynamic = 'force-dynamic';");
  expect(stream).toContain('new ReadableStream<Uint8Array>');
  expect(route).toContain('createLLMCorpusStream(source.getPages(), getLLMText)');
  expect(stream).toContain('async pull(controller)');
  expect(stream).toContain('cancel()');
  expect(stream).toContain('highWaterMark: 0');
  expect(route).not.toContain('Promise.all(pages.map');
  expect(route).not.toContain('slice(');
});

test('stream control preserves separators, propagates errors, and stops after cancel', async () => {
  const rendered = createLLMCorpusStream(['one', 'two'], async (page) => page);
  expect(await new Response(rendered).text()).toBe('one\n\n---\n\ntwo');

  const failing = createLLMCorpusStream(['one', 'two'], async (page) => {
    if (page === 'two') throw new Error('render failed');
    return page;
  });
  const failingReader = failing.getReader();
  expect(new TextDecoder().decode((await failingReader.read()).value)).toBe('one');
  await expect(failingReader.read()).rejects.toThrow('render failed');

  let renders = 0;
  const controlled = createLLMCorpusStream(['first', 'second'], async (page) => {
    renders++;
    return page;
  });
  const reader = controlled.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe('first');
  await reader.cancel();
  expect(renders).toBe(1);
});
