// THE TWO HOPS TELL THE SAME TRUTH. A close travels guest → host edge → control
// plane → client; each proxy rewrites the codes no frame may carry (1005, 1006).
// If the two tables drift, a guest death is 1011 at one hop and something else
// at the next — so the edge's table is imported and compared, not described.
import { test, expect } from 'bun:test';
import { relayedClose as cpRelay } from './sandboxProxy';
import { relayedClose as edgeRelay } from '../../edge/src/wsProxy';

const CODES: Array<number | undefined> = [undefined, 0, 1000, 1001, 1005, 1006, 1008, 1009, 1011, 1012, 4001, 4999];

test('control plane and edge relay every close code to the same code', () => {
  for (const code of CODES) {
    expect({ code, relayed: cpRelay(code, 'r').code }).toEqual({ code, relayed: edgeRelay(code, 'r', 'fallback').code });
  }
});

test('the unsendable codes become explicit, named ones — the same on both hops', () => {
  for (const relay of [(c: number | undefined, r: string) => cpRelay(c, r), (c: number | undefined, r: string) => edgeRelay(c, r, 'fallback')]) {
    expect(relay(1006, 'Connection ended')).toEqual({ code: 1011, reason: 'upstream connection lost (1006: Connection ended)' });
    expect(relay(1005, '')).toEqual({ code: 1011, reason: 'upstream closed without a status (1005)' });
    expect(relay(1001, 'going')).toEqual({ code: 1012, reason: 'upstream going away (1001: going)' });
    // Sendable codes and their reasons pass through untouched.
    expect(relay(1012, 'server restarting')).toEqual({ code: 1012, reason: 'server restarting' });
    expect(relay(4001, 'policy')).toEqual({ code: 4001, reason: 'policy' });
  }
});
