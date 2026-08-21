import { expect, test } from 'bun:test';
import { TEMPLATE_QUOTA_CAPABILITIES } from './auth';

test('template quota capability requires atomic admission', () => {
  expect(TEMPLATE_QUOTA_CAPABILITIES).toEqual({ atomicAdmission: true });
});
