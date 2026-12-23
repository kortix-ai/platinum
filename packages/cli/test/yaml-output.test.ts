// `-o yaml` writes text another member chose: a control character in it must not act in this user's terminal, and
// every string must read back as the same string.
import { afterAll, afterEach, expect, spyOn, test } from 'bun:test';
import { render } from '../src/output';

const write = spyOn(process.stdout, 'write');
afterEach(() => { write.mockReset(); });
afterAll(() => { write.mockRestore(); });
function yaml(data: unknown): string {
  let out = '';
  write.mockImplementation(((s: string) => { out += s; return true; }) as any);
  render(data, 'yaml');
  return out;
}
const RAW = /[^\P{Cc}\n]|\p{Cf}/u;   // any control or format character but the newlines between lines

test('every C0 and C1 character, DEL and format characters come out as escapes, and read back the same', () => {
  const codes = [...Array(0x20).keys(), 0x7f, ...Array.from({ length: 0x20 }, (_, i) => 0x80 + i), 0xad, 0x200b, 0x202e, 0x2066, 0xfeff, 0xe0001];
  const names = codes.map((c) => `a${String.fromCodePoint(c)}b`);
  const out = yaml({ names, rows: names.map((name) => ({ name })) });
  expect(out).not.toMatch(RAW);
  expect(Bun.YAML.parse(out)).toEqual({ names, rows: names.map((name) => ({ name })) });
});

test('a terminal sequence is inert as a value, as a key and on its own', () => {
  const evil = '\u001b]8;;https://evil\u0007Sam\u001b[31m "x" \\ \u009b2J';
  for (const data of [{ name: evil }, { [evil]: { [evil]: 1 } }, [evil], evil]) {
    const out = yaml(data);
    expect(out).not.toMatch(RAW);
    expect(Bun.YAML.parse(out)).toEqual(data);
  }
});

// Bun reads YAML 1.2. What only a YAML 1.1 reader takes for something else is checked by its quotes.
const NOT_TEXT = [
  '', ' ', '~', 'null', 'NULL', 'true', 'False', 'yes', 'No', 'on', 'OFF', 'y', 'N', '001', '0', '-1', '+1', '1.5', '.5', '1.', '1e3', '1.5E-3', '0x1F', '0o17', '017', '0b101', '1_000', '1,000', '190:20:30',
  '.inf', '-.INF', '.NaN', '2026-01-02', '2026-01-02T03:04:05Z', '2026-01-02 03:04:05', '=', '<<', '[]', '{}', '[a', '*foo', '&foo', '!tag', '%x', '@x', '`x', '|', '>', '- a', '-', '---', '...', '? a', '"a"', "'a'", 'a: b', 'a:', ':a', 'a #b', '#a', ',a', ' a', 'a ', 'a\u2028b',
];

test('a string that YAML reads as something else is quoted, as a value and as a key', () => {
  for (const s of NOT_TEXT) {
    expect(yaml(s)).toStartWith('"');
    for (const data of [{ v: s }, [s], [{ v: s }], { [s]: 1 }]) expect(Bun.YAML.parse(yaml(data))).toEqual(data);
  }
});

test('random strings read back the same', () => {
  let seed = 7;
  const pick = (n: number) => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 16) % n;
  const parts = [...'aeExXoOnNyY019_.,+-:#[]{}*&!|>%@`"\'\\/?~= \t\n', 'true', 'é', '😀', '\u001b', '\u0085', '\u202e'];
  for (let i = 0; i < 5000; i++) {
    const s = Array.from({ length: pick(7) }, () => parts[pick(parts.length)]).join('');
    const data = { v: s, list: [s], [`${s}`]: 'key' };
    expect(Bun.YAML.parse(yaml(data))).toEqual(data);
  }
});

test('ordinary words, names, ids and paths stay without quotes', () => {
  for (const s of ['running', 'Café 😀', 'usr_1', 'sbx_01M8KNMSHB', 'eu-west', 'sam@example.com', 'my app (old)', '4vcpu', '/workspace/a.py', '.env', 'ubuntu-24.04', "Sam's", 'a, b']) expect(yaml({ v: s })).toBe(`v: ${s}\n`);
  expect(yaml({ at: '2026-01-01T00:00:00Z', none: null, count: 1, on: true })).toBe('at: "2026-01-01T00:00:00Z"\nnone: null\ncount: 1\n"on": true\n');
});
