export function createLLMCorpusStream<T>(pages: Iterable<T>, render: (page: T) => Promise<string>) {
  const iterator = pages[Symbol.iterator]();
  const encoder = new TextEncoder();
  let first = true;
  let cancelled = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (cancelled) return;
      const next = iterator.next();
      if (next.done) {
        controller.close();
        return;
      }
      try {
        const text = await render(next.value);
        if (cancelled) return;
        if (!first) controller.enqueue(encoder.encode('\n\n---\n\n'));
        controller.enqueue(encoder.encode(text));
        first = false;
      } catch (error) {
        if (!cancelled) controller.error(error);
      }
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
}
