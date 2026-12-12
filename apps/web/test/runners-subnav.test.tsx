// The Runners rows under the sidebar's Runners item (RunnersSubnav in app/dashboard/RunnersTab.tsx).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { RunnersSubnav } from '../app/dashboard/RunnersTab';

test('nothing renders before the org setup is known, so the full list never flashes before "Get started"', () => {
  const api = { get: () => new Promise(() => {}) };   // the setup requests never answer
  assert.equal(renderToStaticMarkup(createElement(RunnersSubnav, { api, active: true, onOpen: () => {} })), '');
});
