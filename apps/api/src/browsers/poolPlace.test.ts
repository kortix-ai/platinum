// decidePlace (poolPlace.ts): the place an org's warm pool is keyed for, from its latest no-proxy creates.
import { describe, expect, test } from 'bun:test';
import { decidePlace, PLACE_WINDOW } from './poolPlace';

const US = { country: 'US' }, DE = { country: 'DE' }, NY = { timezone: 'America/New_York' };

describe('decidePlace', () => {
  test('one create naming a place takes an undecided pool (Kortix\'s first create of the day)', () => {
    expect(decidePlace([US], undefined)).toEqual(US);
  });
  test('one odd create among plain ones does not take the pool (release gate 1bac6d44d)', () => {
    expect(decidePlace([null, null, null, null, null, NY], null)).toBeNull();
    expect(decidePlace([null, null, null, NY], undefined)).toBeNull();
    expect(decidePlace([null, NY], undefined)).toBeUndefined();
  });
  test('plain creates give the pool back once 4 or more are noted and at most 1/4 name its place', () => {
    expect(decidePlace([US, null], US)).toEqual(US);
    expect(decidePlace([US, null, null], US)).toEqual(US);
    expect(decidePlace([US, null, null, null], US)).toBeNull();
    // A fresh process (nothing decided) gives it back from 4 plain creates.
    expect(decidePlace([null, null, null], undefined)).toBeUndefined();
    expect(decidePlace([null, null, null, null], undefined)).toBeNull();
  });
  test('an org mixing the two keeps what it has: no retire-and-refill at every switch', () => {
    const mixed = [US, null, US, null, US, null, US, null];
    expect(mixed.length).toBe(PLACE_WINDOW);
    expect(decidePlace(mixed, US)).toEqual(US);
    expect(decidePlace(mixed, null)).toBeNull();
  });
  test('another place takes the pool when 3/4 of the window name it', () => {
    expect(decidePlace([US, DE, DE, DE, DE, DE, DE, DE], US)).toEqual(DE);
    expect(decidePlace([US, US, US, DE, DE, DE, DE, DE], US)).toEqual(US);
  });
});
