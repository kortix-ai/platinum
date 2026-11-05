import { test, expect, describe } from 'bun:test';
import { freshInstallBillingDefault } from './config';

describe('fresh-install billing default', () => {
  test('no Stripe key on a fresh database starts billing off', () => {
    expect(freshInstallBillingDefault({ stripeConfigured: false, modeChosen: false, hasHistory: false })).toBe('off');
  });

  test('a Stripe key keeps the shadow default, whatever else holds', () => {
    for (const modeChosen of [false, true]) for (const hasHistory of [false, true]) {
      expect(freshInstallBillingDefault({ stripeConfigured: true, modeChosen, hasHistory })).toBeNull();
    }
  });

  test('an explicitly chosen mode always wins', () => {
    expect(freshInstallBillingDefault({ stripeConfigured: false, modeChosen: true, hasHistory: false })).toBeNull();
  });

  test('an install that has already metered or run sandboxes is never switched', () => {
    expect(freshInstallBillingDefault({ stripeConfigured: false, modeChosen: false, hasHistory: true })).toBeNull();
  });
});
