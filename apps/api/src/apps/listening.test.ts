// The tables have the rows Linux prints for a program that listens there. Run: bun test src/apps/listening.test.ts
import { expect, test } from 'bun:test';
import { listeningIn, listensInstead, notListening } from './listening';

const HEAD = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n';
const row = (local: string, state = '0A') => `   0: ${local} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000     0        0 24681 1 0000000000000000 100 0 0 10 0\n`;

test('what listens, and whether a visitor can come by it', () => {
  // 0.0.0.0:80, 127.0.0.1:9229, 127.0.0.53:53, 10.42.0.7:8080, a connection; then [::]:80, [::1]:6379, [::ffff:127.0.0.1]:5000.
  const table = HEAD + row('00000000:0050') + row('0100007F:240D') + row('3500007F:0035') + row('07002A0A:1F90') + row('07002A0A:0050', '01')
    + HEAD + row('00000000000000000000000000000000:0050') + row('00000000000000000000000001000000:18EB') + row('0000000000000000FFFF00000100007F:1388');
  expect(listeningIn(table)).toEqual({ open: [80, 8080], local: [9229, 53, 6379, 5000] });
  expect(listeningIn('')).toEqual({ open: [], local: [] });
});

test('one other port is named, and nothing is guessed', () => {
  expect(listensInstead({ open: [80], local: [9229] }, { port: 3000 })).toBe(80);
  for (const on of [null, { open: [], local: [] }, { open: [80, 443], local: [] }, { open: [80], local: [3000] }, { open: [3000], local: [] }]) expect([on, listensInstead(on, { port: 3000 })]).toEqual([on, null]);
});

test('a port the app has beside the main one is not a guess: another one is still named, and it never is', () => {
  const cfg = { port: 3000, ports: { admin: 9000 } };
  expect(listensInstead({ open: [80, 9000], local: [] }, cfg)).toBe(80);
  expect(listensInstead({ open: [80], local: [] }, cfg)).toBe(80);
  for (const on of [{ open: [9000], local: [] }, { open: [80, 443, 9000], local: [] }, { open: [80, 9000], local: [3000] }]) expect([on, listensInstead(on, cfg)]).toEqual([on, null]);
});

test('a closed port beside the main one is named, and one only its own VM can reach; an open one is not, nor anything when the app is not up', () => {
  const cfg = { port: 3000, ports: { admin: 9000 } };
  expect(notListening({ open: [3000], local: [] }, cfg)).toContain('Nothing listened on port 9000 (admin)');
  expect(notListening({ open: [3000], local: [9000] }, cfg)).toContain('port 9000 (admin) only for its own VM');
  for (const on of [null, { open: [], local: [] }, { open: [8000], local: [3000] }, { open: [3000, 9000], local: [9000] }]) expect([on, notListening(on, cfg)]).toEqual([on, null]);
  expect(notListening({ open: [3000], local: [] }, { port: 3000 })).toBeNull();
});
