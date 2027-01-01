// An upload's folder-cap hold is released only through the volume it was
// planned on. Keyed by upload id alone, the commit/cancel routes (which release
// whether or not the upload is found on the caller's volume) let anyone who
// knew another org's upload id drop that org's hold via a volume of their own.
import { expect, mock, test } from 'bun:test';

mock.module('../db/client', () => ({ db: {}, sql: {}, url: '' }));
const { holdPlan, releasePlan } = await import('./folderUsage');

test("another volume's commit or cancel cannot release a hold", () => {
  let released = 0;
  const later = new Date(Date.now() + 3_600_000);
  holdPlan('vol_A', 'up_1', () => { released++; }, later);
  releasePlan('vol_B', 'up_1');
  expect(released).toBe(0);
  releasePlan('vol_A', 'up_1');
  expect(released).toBe(1);
  releasePlan('vol_A', 'up_1');           // released once, then gone
  expect(released).toBe(1);
});

test('an expired hold is still released when the next plan arrives', () => {
  let released = 0;
  holdPlan('vol_A', 'up_old', () => { released++; }, new Date(Date.now() - 1));
  holdPlan('vol_A', 'up_new', () => {}, new Date(Date.now() + 3_600_000));
  expect(released).toBe(1);
  releasePlan('vol_A', 'up_new');
});
