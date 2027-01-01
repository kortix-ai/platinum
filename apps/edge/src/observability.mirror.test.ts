import { expect, test } from 'bun:test';
import { sentEventLine } from './observability';

// The edge mirrors each event it sends to Better Stack as one journal line, the
// control plane's format, so errwatch reads the dashboard's stream from the host.
test('a sent event is one tagged line naming its last exception', () => {
  const line = sentEventLine({ level: 'error', exception: { values: [{ type: 'Error', value: 'upstream\nreset' }] } });
  expect(line).toBe('[observability] sent error: Error: upstream reset');
  expect(sentEventLine({ level: 'warning', message: 'm', fingerprint: ['a', 'b'] })).toBe('[observability] sent warning fp=a/b: m');
});
