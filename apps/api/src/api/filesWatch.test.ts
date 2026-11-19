import { afterEach, beforeEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { watchPollScript } from './filesWatch';

// A real sh, find and stat. A `find` shim on PATH writes one file into the
// watched directory right after the real find has listed it, which is the
// write that lands during a poll's scan.
let root: string, dir: string, ref: string, next: string, shim: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'watch-poll-'));
  dir = join(root, 'gw'); ref = join(root, '.ref'); next = `${ref}.next`; shim = join(root, 'bin');
  mkdirSync(dir); mkdirSync(shim);
  writeFileSync(join(shim, 'find'), [
    '#!/bin/sh',
    `real=$(PATH=${process.env.PATH} command -v find)`,
    '"$real" "$@"; rc=$?',
    `if [ ! -e ${root}/.injected ]; then : > ${root}/.injected; sleep 0.05; printf x > ${dir}/during-scan.txt; fi`,
    'exit $rc',
  ].join('\n'));
  chmodSync(join(shim, 'find'), 0o755);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const poll = (script: string): string[] => {
  const r = Bun.spawnSync(['sh', '-c', script], { env: { PATH: `${shim}:${process.env.PATH}` } });
  return r.stdout.toString().split('\n').filter(Boolean).map((line) => line.split('|').slice(2).join('|'));
};
const settle = () => Bun.sleepSync(50);

test('a write that lands during a scan is reported by the next poll', () => {
  Bun.spawnSync(['touch', ref]); settle();
  expect(poll(watchPollScript(dir, ref, next))).toEqual([]);
  expect(poll(watchPollScript(dir, ref, next))).toEqual([dir, join(dir, 'during-scan.txt')]);
  expect(poll(watchPollScript(dir, ref, next))).toEqual([]);
});

test('the scan-then-touch poll it replaces loses that write', () => {
  const old = `find '${dir}' -newer '${ref}' ! -path '${ref}' 2>/dev/null | head -500 | while IFS= read -r p; do stat -c '%Y|%F|%n' "$p" 2>/dev/null; done; touch '${ref}'`;
  Bun.spawnSync(['touch', ref]); settle();
  expect(poll(old)).toEqual([]);
  expect(existsSync(join(dir, 'during-scan.txt'))).toBe(true);
  expect(poll(old)).toEqual([]);
});

test('a write before the poll is reported once, and the stamps never list themselves', () => {
  Bun.spawnSync(['touch', ref]); settle();
  writeFileSync(join(root, '.injected'), '');
  writeFileSync(join(dir, 'before.txt'), 'x');
  expect(poll(watchPollScript(dir, ref, next))).toEqual([dir, join(dir, 'before.txt')]);
  expect(poll(watchPollScript(dir, ref, next))).toEqual([]);
  expect(poll(watchPollScript(root, ref, next)).filter((p) => p === ref || p === next)).toEqual([]);
});
