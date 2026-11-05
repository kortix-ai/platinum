import { expect, test } from 'bun:test';
import { fruitlessStreak, vmHealWaitMinutes, VM_HEAL_USEFUL_BYTES } from './vmDiskHeal';

test('fruitless heals count from the newest and stop at one that freed something', () => {
  expect(fruitlessStreak([])).toBe(0);
  expect(fruitlessStreak([0, 0, 0])).toBe(3);
  expect(fruitlessStreak([null, 4096, 0])).toBe(3);
  expect(fruitlessStreak([VM_HEAL_USEFUL_BYTES, 0, 0])).toBe(0);
  expect(fruitlessStreak([0, VM_HEAL_USEFUL_BYTES, 0])).toBe(1);
});

test('the wait doubles per fruitless heal, from an hour, capped at a day', () => {
  expect([0, 1, 2, 3, 4, 5, 6, 50].map(vmHealWaitMinutes)).toEqual([60, 120, 240, 480, 960, 1440, 1440, 1440]);
});

test('a full box that frees nothing is healed and reported 6 times in 3 days, not 72', () => {
  // Hourly reconciler ticks; a heal and its critical event happen when the
  // current wait has passed since the last one.
  let last = -Infinity, freed: number[] = [], fired = 0;
  for (let h = 0; h < 72; h++) {
    if (h * 60 - last >= vmHealWaitMinutes(fruitlessStreak(freed))) { fired++; last = h * 60; freed = [0, ...freed]; }
  }
  expect(fired).toBe(6);
});
