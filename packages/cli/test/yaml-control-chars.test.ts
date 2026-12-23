// `-o yaml` writes text another member chose: a control character in it must not act in this user's terminal, and
// the output must still read back as the same value.
import { afterEach, expect, spyOn, test } from 'bun:test';
import { render } from '../src/output';

const write = spyOn(process.stdout, 'write');
afterEach(() => { write.mockReset(); });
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

test('plain text is written as before', () => {
  expect(yaml({ name: 'Café 😀', id: 'usr_1', at: '2026-01-01T00:00:00Z', none: null })).toBe('name: Café 😀\nid: usr_1\nat: "2026-01-01T00:00:00Z"\nnone: null\n');
});
