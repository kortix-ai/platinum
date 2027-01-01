// Rendering. Human table by default (TTY-gated colour, honours NO_COLOR); JSON
// or YAML on demand for scripting. Porcelain commands pass explicit columns; the
// generic `pt api` and unknown shapes fall back to JSON so nothing is truncated.
import pc from 'picocolors';

export const useColor = !!process.stdout.isTTY && !process.env.NO_COLOR && process.env.TERM !== 'dumb';
const c = {
  dim: (s: string) => (useColor ? pc.dim(s) : s),
  bold: (s: string) => (useColor ? pc.bold(s) : s),
  head: (s: string) => (useColor ? pc.dim(pc.bold(s)) : s),
};
export const paint = {
  green: (s: string) => (useColor ? pc.green(s) : s),
  yellow: (s: string) => (useColor ? pc.yellow(s) : s),
  red: (s: string) => (useColor ? pc.red(s) : s),
  cyan: (s: string) => (useColor ? pc.cyan(s) : s),
  dim: c.dim,
  bold: c.bold,
};

/** `color`: how to paint the cell, applied after it is made terminal-safe, so its own escape codes survive. */
export interface Column { key: string; header?: string; get?: (row: any) => unknown; color?: (row: any) => ((s: string) => string) | undefined }

// Public entrypoint every command uses.
export function render(data: unknown, format: string, columns?: Column[]): void {
  if (data === undefined) return;
  if (format === 'json') return void process.stdout.write(JSON.stringify(data, null, 2) + '\n');
  if (format === 'yaml') return void process.stdout.write(toYaml(data) + '\n');
  process.stdout.write(toTable(data, columns) + '\n');
}

/**
 * Server text made safe for a terminal: control and format characters (ESC,
 * newlines, line separators, bidi overrides) become '?'. The few that real text needs stay:
 * the joiners (Persian spelling, emoji of several parts) and the tags of flag emoji. Variation
 * selectors are not format characters, so they stay too. An org name, an app or browser name is
 * text another member chose, and printed raw an ANSI/OSC sequence in it acts
 * in this user's terminal: fake links, the window title, the clipboard on
 * some terminals (review 2026-11-16).
 */
export function termSafe(v: unknown): string {
  return String(v).replace(/(?![\u200c\u200d\u{e0020}-\u{e007f}])[\p{Cc}\p{Cf}\u2028\u2029]/gu, '?');
}

/**
 * The same for text that may honestly have several lines: an error message, a build log in one. Tabs stay, and every
 * line after the first starts with `  | `, which no line of the CLI's own does. So a message that contains
 * "\n✓ deleted" or a question cannot pass for a line that the CLI wrote.
 */
export function termLines(v: unknown): string {
  const lines = String(v).replace(/\r\n|[\u2028\u2029]/g, '\n').trimEnd().split('\n');
  return lines.map((l) => l.split('\t').map(termSafe).join('\t')).join('\n  | ');
}

function cell(v: unknown): string {
  if (v === null || v === undefined) return c.dim('-');
  if (typeof v === 'object') return termSafe(JSON.stringify(v));
  return termSafe(v);
}

export function toTable(data: unknown, columns?: Column[]): string {
  const rows = Array.isArray(data) ? data : null;
  // Array of objects → columnar table.
  if (rows && rows.length && typeof rows[0] === 'object' && rows[0] !== null) {
    const cols: Column[] = columns ?? Object.keys(rows[0] as object).slice(0, 8).map((k) => ({ key: k }));
    const headers = cols.map((col) => (col.header ?? col.key).toUpperCase());
    const body = rows.map((r) => cols.map((col) => { const v = cell(col.get ? col.get(r) : (r as any)[col.key]); return col.color?.(r)?.(v) ?? v; }));
    const widths = headers.map((h, i) => Math.max(strip(h).length, ...body.map((row) => strip(row[i]).length)));
    const line = (vals: string[], head = false) =>
      vals.map((v, i) => pad(head ? c.head(vals[i]) : v, widths[i], strip(v).length)).join('  ');
    return [line(headers, true), ...body.map((row) => line(row))].join('\n');
  }
  if (rows) return rows.length ? rows.map(cell).join('\n') : c.dim('(none)');
  // Single object → key/value table.
  if (data && typeof data === 'object') {
    const entries = Object.entries(data as object);
    const w = Math.max(0, ...entries.map(([k]) => k.length));
    return entries.map(([k, v]) => `${c.dim(pad(k, w, k.length))}  ${cell(v)}`).join('\n');
  }
  return cell(data);
}

// visible length (strip ANSI) so colour codes don't skew column widths
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');
const pad = (s: string, width: number, visible = strip(s).length) => s + ' '.repeat(Math.max(0, width - visible));

// Minimal YAML for scalars / arrays / plain objects — enough for CLI output
// without pulling a yaml dependency into the bundle.
function toYaml(data: unknown, indent = 0): string {
  const pre = '  '.repeat(indent);
  if (Array.isArray(data)) {
    if (!data.length) return pre + '[]';
    return data.map((v) => {
      if (v && typeof v === 'object') return pre + '- ' + toYaml(v, indent + 1).replace(/^\s+/, '');
      return pre + '- ' + scalar(v);
    }).join('\n');
  }
  if (data && typeof data === 'object') {
    const entries = Object.entries(data as object);
    if (!entries.length) return pre + '{}';
    return entries.map(([k, v]) => {
      if (v && typeof v === 'object') return `${pre}${scalar(k)}:\n${toYaml(v, indent + 1)}`;
      return `${pre}${scalar(k)}: ${scalar(v)}`;
    }).join('\n');
  }
  return pre + scalar(data);
}
function scalar(v: unknown): string {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'string') return plain(v) ? v : JSON.stringify(v).replace(UNSAFE, yamlEscape);
  return String(v);
}
// Not written as they are: control and format characters act in the terminal (termSafe), and to YAML the others end a
// line or are not text. JSON.stringify leaves all but C0 as they are.
const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\uFFFE\uFFFF]/gu;
const YAML_WORD = /^(null|true|false|yes|no|on|off|y|n)$/i;
// Every number and date of YAML 1.1 and 1.2 is made of these: 001, 1_000, 1.5e3, 0x1f, 0o17, 2026-01-02.
const YAML_NUMBER = /^\.?\d[\d_.,a-foxz+-]*$/i;
/** Whether a string reads back as itself without quotes, in YAML 1.1 too. In doubt it is quoted. */
function plain(s: string): boolean {
  return /^(\.?[\p{L}_]|[\p{N}/])/u.test(s) && !/[:#]|\s$/.test(s) && s.search(UNSAFE) < 0
    && !YAML_WORD.test(s) && !YAML_NUMBER.test(s) && !/^\.(inf|nan)$/i.test(s);
}
function yamlEscape(ch: string): string {
  const hex = ch.codePointAt(0)!.toString(16);
  return hex.length > 4 ? `\\U${hex.padStart(8, '0')}` : `\\u${hex.padStart(4, '0')}`;
}
