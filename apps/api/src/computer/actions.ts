// Computer use: a sandbox's desktop driven by screenshot, mouse and keyboard
// (POST /v1/sandboxes/:id/computer/action and /computer/screenshot).
//
// The whole contract lives here and is pure: the request body, how each action
// becomes the argv the guest runs, how long it may take, and how the guest's
// answer reads back. The routes (api/sandboxes.ts) only load the sandbox, run the
// argv through the in-VM agent's exec (the same vsock path as /exec, so no host or
// guest agent change), and answer with what parseReply() made of it.
//
// The action names and fields are the ones computer-use models emit as tool calls
// (`left_click` with `coordinate: [x, y]`, `key` with `text: "ctrl+l"`, `scroll`
// with `scroll_direction` and `scroll_amount`, ...), so an agent loop passes the
// model's tool input through unchanged and gets the screenshot back in the reply.
//
// Nothing the caller sends reaches a shell. The guest runs one fixed script
// (GUEST_SCRIPT) with `sh -c`, and every value is a positional argument after it:
// the script hands them to xdotool as its own argv ("$@"), never through eval or
// interpolation. On top of that, every value is bounded and shaped here: integer
// coordinates, keysyms from a fixed alphabet, text without NUL, a closed set of
// modifiers, and no argument that xdotool could read as an option of its own.

import { z } from 'zod';

/** The desktop template's X display (computer/desktop.ts starts it). */
export const DESKTOP_DISPLAY = ':1';
/** What a caller is told to use when the sandbox has no desktop. */
export const DESKTOP_TEMPLATE_NAME = 'pt-desktop';

/** Coordinates are screen pixels. The largest screen the template makes is 3840x2160
 *  (desktop.ts DESKTOP_MAX); X clamps anything past the edge, so this bound only keeps
 *  numbers sane, it does not have to know the sandbox's resolution. */
export const MAX_COORD = 7680;
/** Characters one `type` may send. xdotool types about one character per TYPE_DELAY_MS. */
export const MAX_TYPE_CHARS = 4000;
/** xdotool's per-character delay for `type` (its own default). */
export const TYPE_DELAY_MS = 12;
/** One `key` may press at most this many combinations in sequence ("ctrl+a Delete"). */
export const MAX_KEY_COMBOS = 16;
export const MAX_KEY_CHARS = 256;
/** `wait` and `hold_key` take at most this many seconds. */
export const MAX_DURATION_S = 30;
/** Scroll clicks per call. */
export const MAX_SCROLL_AMOUNT = 50;
/** After a state-changing action, the screenshot waits this long so the screen shows
 *  its effect (a menu opening, a page starting to paint). The caller can change it. */
export const DEFAULT_SETTLE_MS = 300;
export const MAX_SETTLE_MS = 10_000;

export const COMPUTER_ACTIONS = [
  'screenshot', 'cursor_position', 'mouse_move',
  'left_click', 'right_click', 'middle_click', 'double_click', 'triple_click',
  'left_click_drag', 'left_mouse_down', 'left_mouse_up',
  'scroll', 'key', 'hold_key', 'type', 'wait',
] as const;
export type ComputerActionName = typeof COMPUTER_ACTIONS[number];

const coord = z.tuple([
  z.number().int().min(0).max(MAX_COORD),
  z.number().int().min(0).max(MAX_COORD),
]);

export const ComputerActionBody = z.object({
  action: z.enum(COMPUTER_ACTIONS),
  coordinate: coord.optional(),
  start_coordinate: coord.optional(),
  text: z.string().max(MAX_TYPE_CHARS).optional(),
  scroll_direction: z.enum(['up', 'down', 'left', 'right']).optional(),
  scroll_amount: z.number().int().min(1).max(MAX_SCROLL_AMOUNT).optional(),
  duration: z.number().min(0).max(MAX_DURATION_S).optional(),
  /** Return a screenshot taken after the action. Default true for every action but
   *  cursor_position; `screenshot` always returns one. */
  screenshot: z.boolean().optional(),
  /** Milliseconds between the action and its screenshot. */
  settle_ms: z.number().int().min(0).max(MAX_SETTLE_MS).optional(),
}).strict();
export type ComputerAction = z.infer<typeof ComputerActionBody>;

export const ComputerScreenshotBody = z.object({}).strict();

/** A request the guest is never asked to run: 400 with this message. */
export class ComputerInputError extends Error {}

/** What the guest prints after the action: nothing, the cursor, or the cursor and a screenshot. */
export type ReplyMode = 'none' | 'pos' | 'shot';

export interface ComputerPlan {
  /** The exec argv: `sh -c GUEST_SCRIPT pt-computer <mode> <settle s> <xdotool args...>`. */
  argv: string[];
  mode: ReplyMode;
  /** True when the action moves, clicks, scrolls or types: repeating it is not harmless. */
  input: boolean;
  /** The exec's timeout: the action's own time plus room for the screenshot. */
  timeoutMs: number;
}

// ── keys ────────────────────────────────────────────────────────────────────

/** One combination: keysym names joined by '+' ("ctrl+shift+t", "Return", "KP_Enter",
 *  "a", "F5", "XF86AudioMute"). Letters, digits and '_' only in a name, which every X
 *  keysym name is; punctuation keys go by their names ("minus", "slash", "comma"). */
const KEYSYM = /^[A-Za-z0-9_]{1,40}$/;

/** Splits "ctrl+a Delete" into ["ctrl+a", "Delete"] and checks every keysym. A lone
 *  '+' or a trailing '+' ("ctrl++") is refused: xdotool would read it as no key. */
export function parseKeyCombos(text: string | undefined, what = 'text'): string[] {
  if (text === undefined || text.trim() === '') throw new ComputerInputError(`${what} is required: an xdotool key name or combination such as "Return" or "ctrl+l"`);
  if (text.length > MAX_KEY_CHARS) throw new ComputerInputError(`${what} is at most ${MAX_KEY_CHARS} characters`);
  const combos = text.trim().split(/\s+/);
  if (combos.length > MAX_KEY_COMBOS) throw new ComputerInputError(`${what} has at most ${MAX_KEY_COMBOS} key combinations`);
  for (const combo of combos) {
    for (const k of combo.split('+')) {
      if (!KEYSYM.test(k)) {
        throw new ComputerInputError(`${what}: "${combo.slice(0, 64)}" is not a key combination: use X keysym names joined by "+" `
          + '(letters, digits and "_" only; punctuation by name, such as "minus", "plus" or "slash")');
      }
    }
  }
  return combos.map(normalizeCombo);
}

/** Names models commonly send that xdotool spells differently. Applied per key, case-insensitively. */
const KEY_ALIASES: Record<string, string> = {
  enter: 'Return', return: 'Return', esc: 'Escape', escape: 'Escape', backspace: 'BackSpace',
  del: 'Delete', delete: 'Delete', tab: 'Tab', space: 'space', pageup: 'Page_Up', pagedown: 'Page_Down',
  page_up: 'Page_Up', page_down: 'Page_Down', home: 'Home', end: 'End', insert: 'Insert',
  up: 'Up', down: 'Down', left: 'Left', right: 'Right',
  arrowup: 'Up', arrowdown: 'Down', arrowleft: 'Left', arrowright: 'Right',
  control: 'ctrl', ctrl: 'ctrl', cmd: 'super', command: 'super', win: 'super', meta: 'super', super: 'super',
  option: 'alt', alt: 'alt', shift: 'shift',
};
function normalizeCombo(combo: string): string {
  return combo.split('+').map((k) => KEY_ALIASES[k.toLowerCase()] ?? k).join('+');
}

/** Modifiers held during a click or scroll (`text: "shift"`, `"ctrl+shift"`). */
const MODIFIERS = new Set(['shift', 'ctrl', 'alt', 'super']);
function parseModifiers(text: string | undefined): string[] {
  if (text === undefined || text === '') return [];
  const mods = text.trim().split('+').map((k) => KEY_ALIASES[k.toLowerCase()] ?? k.toLowerCase());
  for (const m of mods) {
    if (!MODIFIERS.has(m)) throw new ComputerInputError(`text: "${text.slice(0, 64)}" is not a modifier list: use shift, ctrl, alt or super, joined by "+"`);
  }
  return [...new Set(mods)];
}

// ── the plan ────────────────────────────────────────────────────────────────

const BUTTON = { left: '1', middle: '2', right: '3' } as const;
const SCROLL_BUTTON = { up: '4', down: '5', left: '6', right: '7' } as const;

function need<T>(v: T | undefined, field: string, action: string): T {
  if (v === undefined) throw new ComputerInputError(`${field} is required for ${action}`);
  return v;
}
function refuse(b: ComputerAction, fields: Array<keyof ComputerAction>): void {
  for (const f of fields) if (b[f] !== undefined) throw new ComputerInputError(`${f} is not used by ${b.action}`);
}
// No --sync: it waits for the pointer to move, and one already at the target never
// does (15 s until xdotool gives up, measured). X applies the move before the next
// request on the same connection anyway.
const moveTo = (c: [number, number] | undefined): string[] => (c ? ['mousemove', String(c[0]), String(c[1])] : []);
/** Modifiers down, the action, modifiers up: one xdotool chain, so a failure part-way
 *  still runs in the same process (xdotool releases nothing on its own). */
const withModifiers = (mods: string[], args: string[]): string[] => (mods.length
  ? ['keydown', mods.join('+'), ...args, 'keyup', mods.join('+')]
  : args);
const seconds = (ms: number) => (ms / 1000).toFixed(3);
/** `n` presses of a button, `gapS` seconds apart. Not xdotool's `click`, which waits about
 *  100 ms per click on its own (104 ms against 4 ms for mousedown + mouseup, measured). */
function presses(button: string, n: number, gapS: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < n; i++) out.push(...(i ? ['sleep', gapS] : []), 'mousedown', button, 'mouseup', button);
  return out;
}

/**
 * The guest argv for one action, or ComputerInputError. Pure.
 *
 * xdotool reads its argv as a chain of commands; every value here is a number, a
 * checked keysym, or (for `type`, which is always last) text after `--`, so no value
 * can start a command or an option of its own.
 */
export function planAction(b: ComputerAction): ComputerPlan {
  let x: string[] = [];
  let actionMs = 0;
  const mode: ReplyMode = b.action === 'cursor_position' ? 'pos'
    : b.action === 'screenshot' || (b.screenshot ?? true) ? 'shot' : 'pos';
  let settleMs = b.settle_ms ?? DEFAULT_SETTLE_MS;

  switch (b.action) {
    case 'screenshot':
    case 'cursor_position':
      refuse(b, ['coordinate', 'start_coordinate', 'text', 'scroll_direction', 'scroll_amount', 'duration']);
      if (b.action === 'cursor_position' && b.screenshot) throw new ComputerInputError('screenshot is not used by cursor_position');
      settleMs = b.settle_ms ?? 0;
      break;
    case 'wait': {
      refuse(b, ['coordinate', 'start_coordinate', 'text', 'scroll_direction', 'scroll_amount']);
      const d = need(b.duration, 'duration', 'wait');
      // The wait is the settle before the screenshot: one exec, no xdotool.
      settleMs = Math.round(d * 1000);
      actionMs = settleMs;
      break;
    }
    case 'mouse_move':
      refuse(b, ['start_coordinate', 'text', 'scroll_direction', 'scroll_amount', 'duration']);
      x = moveTo(need(b.coordinate, 'coordinate', b.action));
      break;
    case 'left_click': case 'right_click': case 'middle_click': case 'double_click': case 'triple_click': {
      refuse(b, ['start_coordinate', 'scroll_direction', 'scroll_amount', 'duration']);
      const button = b.action === 'right_click' ? BUTTON.right : b.action === 'middle_click' ? BUTTON.middle : BUTTON.left;
      const repeat = b.action === 'double_click' ? 2 : b.action === 'triple_click' ? 3 : 1;
      x = [...moveTo(b.coordinate), ...withModifiers(parseModifiers(b.text), presses(button, repeat, '0.08'))];
      actionMs = (repeat - 1) * 80;
      break;
    }
    case 'left_click_drag': {
      refuse(b, ['text', 'scroll_direction', 'scroll_amount', 'duration']);
      const from = need(b.start_coordinate, 'start_coordinate', b.action);
      const to = need(b.coordinate, 'coordinate', b.action);
      // Pauses and an intermediate move: toolkits that start a drag only after the
      // pointer moved with the button down (GTK, Chromium) see a real drag.
      const mid: [number, number] = [Math.round((from[0] + to[0]) / 2), Math.round((from[1] + to[1]) / 2)];
      x = [...moveTo(from), 'mousedown', BUTTON.left, 'sleep', '0.1', ...moveTo(mid), 'sleep', '0.05', ...moveTo(to), 'sleep', '0.1', 'mouseup', BUTTON.left];
      actionMs = 250;
      break;
    }
    case 'left_mouse_down': case 'left_mouse_up':
      refuse(b, ['start_coordinate', 'text', 'scroll_direction', 'scroll_amount', 'duration']);
      x = [...moveTo(b.coordinate), b.action === 'left_mouse_down' ? 'mousedown' : 'mouseup', BUTTON.left];
      break;
    case 'scroll': {
      refuse(b, ['start_coordinate', 'duration']);
      const dir = need(b.scroll_direction, 'scroll_direction', 'scroll');
      const n = b.scroll_amount ?? 3;
      x = [...moveTo(b.coordinate), ...withModifiers(parseModifiers(b.text), presses(SCROLL_BUTTON[dir], n, '0.03'))];
      actionMs = n * 30;
      break;
    }
    case 'key':
      refuse(b, ['coordinate', 'start_coordinate', 'scroll_direction', 'scroll_amount', 'duration']);
      x = ['key', '--delay', '20', ...parseKeyCombos(b.text)];
      actionMs = 20 * x.length;
      break;
    case 'hold_key': {
      refuse(b, ['coordinate', 'start_coordinate', 'scroll_direction', 'scroll_amount']);
      const combos = parseKeyCombos(b.text);
      const d = need(b.duration, 'duration', 'hold_key');
      x = ['keydown', ...combos, 'sleep', d.toFixed(3), 'keyup', ...[...combos].reverse()];
      actionMs = Math.round(d * 1000);
      break;
    }
    case 'type': {
      refuse(b, ['coordinate', 'start_coordinate', 'scroll_direction', 'scroll_amount', 'duration']);
      const text = need(b.text, 'text', 'type');
      if (text === '') throw new ComputerInputError('text is required for type');
      if (text.includes('\0')) throw new ComputerInputError('text contains a NUL byte');
      // `type` takes every argument after it as text, so it is always the chain's last
      // command, and `--` ends xdotool's options: text starting with '-' is typed as is.
      x = ['type', '--delay', String(TYPE_DELAY_MS), '--', text];
      actionMs = [...text].length * (TYPE_DELAY_MS + 4);
      break;
    }
  }

  if (mode !== 'shot') settleMs = b.action === 'wait' ? settleMs : 0;
  const timeoutMs = 5_000 + READY_WAIT_S * 1000 + actionMs + settleMs + (mode === 'shot' ? 5_000 : 0);
  return {
    argv: ['sh', '-c', GUEST_SCRIPT, 'pt-computer', mode, seconds(settleMs), ...x],
    mode,
    input: x.length > 0,
    timeoutMs,
  };
}

/** The screenshot alone (POST /computer/screenshot). */
export function planScreenshot(): ComputerPlan {
  return planAction({ action: 'screenshot' });
}

// ── the guest side ──────────────────────────────────────────────────────────

/** Exit codes GUEST_SCRIPT answers with. */
export const EXIT_NO_DISPLAY = 90;
export const EXIT_NO_TOOLS = 91;
export const EXIT_ACTION_FAILED = 92;
export const EXIT_SCREENSHOT_FAILED = 93;

/** The desktop template's session directory and the mark it writes once the window
 *  manager and the taskbar are up (computer/desktop.ts). A taskbar that has just started
 *  drops clicks (measured on prod: a click 1 s after tint2 started opened nothing, the
 *  same click 6 s later opened the terminal), so the script waits for the mark, at most
 *  READY_WAIT_S, when the directory exists. A display without it is driven at once. */
export const DESKTOP_RUN_DIR = '/run/pt-desktop';
export const DESKTOP_READY = `${DESKTOP_RUN_DIR}/ready`;
export const READY_WAIT_S = 10;

/**
 * Run by the guest as `sh -c GUEST_SCRIPT pt-computer <mode> <settle> <xdotool args...>`.
 * Fixed text: nothing a caller sends is part of it. Prints, by mode:
 *   pos:  X=<x>\nY=<y>
 *   shot: X=<x>\nY=<y>\n<width> <height>\n<PNG as base64>
 * The PNG goes through base64 because exec's stdout is a JSON string.
 */
export const GUEST_SCRIPT = [
  `export DISPLAY=${DESKTOP_DISPLAY}`,
  `[ -S /tmp/.X11-unix/X${DESKTOP_DISPLAY.slice(1)} ] || { echo 'no X display ${DESKTOP_DISPLAY}' >&2; exit ${EXIT_NO_DISPLAY}; }`,
  `command -v xdotool >/dev/null 2>&1 && command -v scrot >/dev/null 2>&1 || { echo 'xdotool or scrot is missing' >&2; exit ${EXIT_NO_TOOLS}; }`,
  `if [ -d ${DESKTOP_RUN_DIR} ]; then n=0; until [ -f ${DESKTOP_READY} ] || [ $n -ge ${READY_WAIT_S * 10} ]; do sleep 0.1; n=$((n+1)); done; fi`,
  'm=$1 s=$2; shift 2',
  `if [ $# -gt 0 ]; then xdotool "$@" || exit ${EXIT_ACTION_FAILED}; fi`,
  '[ "$m" = none ] && exit 0',
  'case $s in 0|0.000) ;; *) sleep "$s";; esac',
  "xdotool getmouselocation --shell | sed -n '1,2p'",
  '[ "$m" = shot ] || exit 0',
  'xdotool getdisplaygeometry',
  `f=$(mktemp --suffix=.png) || exit ${EXIT_SCREENSHOT_FAILED}`,
  `scrot -o -z "$f" || { rm -f "$f"; exit ${EXIT_SCREENSHOT_FAILED}; }`,
  'base64 -w0 "$f"; r=$?; rm -f "$f"; exit $r',
].join('\n');

// ── the answer ──────────────────────────────────────────────────────────────

export interface ComputerReply {
  /** Where the pointer is after the action. */
  cursor: { x: number; y: number };
  /** The screen's size in pixels, with a screenshot. */
  display?: { width: number; height: number };
  /** The screenshot after the action, a PNG as base64. */
  screenshot?: { type: 'image/png'; data: string; bytes: number };
  /** The action was done, but its screenshot failed: take a new screenshot, do not repeat the action. */
  screenshot_error?: string;
}

export type ComputerOutcome =
  | { ok: true; reply: ComputerReply }
  | { ok: false; status: 409 | 422 | 502; code: string; error: string };

/**
 * The exec's result read back. `r` is null when the guest gave no answer.
 *
 * The guest prints the pointer only after the whole action is done, so an answer that
 * has it and no image means the click or the text went in and only the screenshot
 * failed. That is a success with `screenshot_error`: an error would make the caller
 * repeat the click. Without that proof an input's failure says it may have been done.
 */
export function parseReply(mode: ReplyMode, input: boolean, r: { ok?: boolean; exit_code?: number; stdout?: string; stderr?: string; error?: string } | null): ComputerOutcome {
  const unsure = input ? '. The action may have been done: take a screenshot before you repeat it' : '';
  if (!r) return { ok: false, status: 502, code: 'exec_failed', error: `the sandbox did not answer the computer action${unsure}` };
  const exit = r.exit_code ?? (r.ok ? 0 : 1);
  const tail = (r.stderr ?? r.error ?? '').trim().slice(-300);
  if (exit === EXIT_NO_DISPLAY || exit === EXIT_NO_TOOLS) {
    return {
      ok: false, status: 409, code: 'desktop_unavailable',
      error: `this sandbox has no desktop to drive (${tail || 'no display'}). Create it from the ${DESKTOP_TEMPLATE_NAME} template; a sandbox from another template has no X display.`,
    };
  }
  if (exit === EXIT_ACTION_FAILED) return { ok: false, status: 422, code: 'computer_action_failed', error: `the action failed: ${tail || 'xdotool exited non-zero'}` };
  if (mode === 'none') return { ok: true, reply: { cursor: { x: 0, y: 0 } } };

  const lines = (r.stdout ?? '').split('\n');
  const num = (line: string | undefined, key: string) => {
    const m = line?.match(new RegExp(`^${key}=(-?\\d+)$`));
    return m ? Number(m[1]) : NaN;
  };
  const cursor = { x: num(lines[0], 'X'), y: num(lines[1], 'Y') };
  const done = Number.isFinite(cursor.x) && Number.isFinite(cursor.y);
  const geo = lines[2]?.match(/^(\d+) (\d+)$/);
  const data = (lines[3] ?? '').trim();
  const image = exit === 0 && geo !== undefined && geo !== null && /^[A-Za-z0-9+/]+=*$/.test(data);
  if (mode === 'shot' && !image && (done || exit === EXIT_SCREENSHOT_FAILED)) {
    const error = exit === 0 ? 'the guest\'s answer had no screenshot' : `the screenshot failed: ${tail || `the guest answered exit ${exit}`}`;
    if (input && done) return { ok: true, reply: { cursor, screenshot_error: error } };
    return { ok: false, status: 502, code: 'screenshot_failed', error: error + unsure };
  }
  if (exit !== 0) return { ok: false, status: 502, code: 'computer_action_failed', error: `the guest answered exit ${exit}: ${tail}${unsure}` };
  if (!done) return { ok: false, status: 502, code: 'computer_action_failed', error: `the guest's answer had no cursor position${unsure}` };
  if (mode === 'pos' || !geo) return { ok: true, reply: { cursor } };
  return {
    ok: true,
    reply: {
      cursor,
      display: { width: Number(geo[1]), height: Number(geo[2]) },
      screenshot: { type: 'image/png', data, bytes: Math.floor(data.length * 3 / 4) - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0) },
    },
  };
}
