import test from 'node:test';
import assert from 'node:assert/strict';
import { browserWebSocketOrigin } from '../lib/runtime-origin.ts';

test('terminal uses its sandbox API origin without changing the global client', () => {
  assert.equal(browserWebSocketOrigin('https://us-east.api.platinum.dev'), 'wss://us-east.api.platinum.dev');
  assert.equal(browserWebSocketOrigin('https://api.platinum.dev'), 'wss://api.platinum.dev');
  assert.equal(browserWebSocketOrigin('https://api-dev.platinum.dev'), 'wss://api-dev.platinum.dev');
  assert.equal(browserWebSocketOrigin('http://localhost:3000/'), 'ws://localhost:3000');
  assert.throws(() => browserWebSocketOrigin('javascript:alert(1)'));
  assert.throws(() => browserWebSocketOrigin('https://user:password@example.test'));
});
