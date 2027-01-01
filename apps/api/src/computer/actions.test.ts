// Computer use's contract: what each action makes the guest run, what is refused
// before anything runs, and how the guest's answer reads back.
import { test, expect } from 'bun:test';
import { existsSync } from 'node:fs';
import {
  ComputerActionBody, ComputerInputError, GUEST_SCRIPT, parseKeyCombos, parseReply, planAction, planScreenshot,
  EXIT_ACTION_FAILED, EXIT_NO_DISPLAY, EXIT_NO_TOOLS, EXIT_SCREENSHOT_FAILED, MAX_TYPE_CHARS,
  type ComputerAction,
} from './actions';
import { runtimeRefusal } from '../runtimeGate';
import { sealedRouteFor } from '../browsers/sealedSandbox';

/** The xdotool argv of a plan (after sh -c SCRIPT $0 mode settle). */
const xargs = (b: ComputerAction) => planAction(ComputerActionBody.parse(b)).argv.slice(6);
const head = (b: ComputerAction) => planAction(ComputerActionBody.parse(b)).argv.slice(0, 6);

test('every plan is the one fixed script, its $0, the reply mode and the settle time', () => {
  const [sh, c, script, zero, mode, settle] = head({ action: 'left_click', coordinate: [10, 20] });
  expect([sh, c, script, zero]).toEqual(['sh', '-c', GUEST_SCRIPT, 'pt-computer']);
  expect(mode).toBe('shot');
  expect(settle).toBe('0.300');
  expect(head({ action: 'left_click', coordinate: [10, 20], screenshot: false })[4]).toBe('pos');
  expect(head({ action: 'cursor_position' }).slice(4)).toEqual(['pos', '0.000']);
  expect(planScreenshot().argv.slice(4)).toEqual(['shot', '0.000']);
  expect(head({ action: 'wait', duration: 1.5 }).slice(4)).toEqual(['shot', '1.500']);
});

test('each action maps onto xdotool commands', () => {
  expect(xargs({ action: 'screenshot' })).toEqual([]);
  expect(xargs({ action: 'mouse_move', coordinate: [5, 6] })).toEqual(['mousemove', '5', '6']);
  expect(xargs({ action: 'left_click', coordinate: [5, 6] })).toEqual(['mousemove', '5', '6', 'mousedown', '1', 'mouseup', '1']);
  expect(xargs({ action: 'left_click' })).toEqual(['mousedown', '1', 'mouseup', '1']);
  expect(xargs({ action: 'right_click', coordinate: [1, 2] })).toEqual(['mousemove', '1', '2', 'mousedown', '3', 'mouseup', '3']);
  expect(xargs({ action: 'middle_click' })).toEqual(['mousedown', '2', 'mouseup', '2']);
  expect(xargs({ action: 'double_click' })).toEqual(['mousedown', '1', 'mouseup', '1', 'sleep', '0.08', 'mousedown', '1', 'mouseup', '1']);
  expect(xargs({ action: 'triple_click' }).filter((a) => a === 'mousedown')).toHaveLength(3);
  expect(xargs({ action: 'left_click', coordinate: [5, 6], text: 'ctrl+Shift' }))
    .toEqual(['mousemove', '5', '6', 'keydown', 'ctrl+shift', 'mousedown', '1', 'mouseup', '1', 'keyup', 'ctrl+shift']);
  expect(xargs({ action: 'left_click_drag', start_coordinate: [0, 0], coordinate: [100, 50] }))
    .toEqual(['mousemove', '0', '0', 'mousedown', '1', 'sleep', '0.1', 'mousemove', '50', '25', 'sleep', '0.05', 'mousemove', '100', '50', 'sleep', '0.1', 'mouseup', '1']);
  expect(xargs({ action: 'left_mouse_down', coordinate: [3, 4] })).toEqual(['mousemove', '3', '4', 'mousedown', '1']);
  expect(xargs({ action: 'left_mouse_up' })).toEqual(['mouseup', '1']);
  expect(xargs({ action: 'scroll', scroll_direction: 'down', scroll_amount: 2, coordinate: [9, 9] }))
    .toEqual(['mousemove', '9', '9', 'mousedown', '5', 'mouseup', '5', 'sleep', '0.03', 'mousedown', '5', 'mouseup', '5']);
  expect(xargs({ action: 'scroll', scroll_direction: 'up' }).filter((a) => a === '4')).toHaveLength(6); // default 3, down+up each
  expect(xargs({ action: 'scroll', scroll_direction: 'left', scroll_amount: 1 })).toEqual(['mousedown', '6', 'mouseup', '6']);
  expect(xargs({ action: 'scroll', scroll_direction: 'right', scroll_amount: 1 })).toEqual(['mousedown', '7', 'mouseup', '7']);
  expect(xargs({ action: 'key', text: 'ctrl+l' })).toEqual(['key', '--delay', '20', 'ctrl+l']);
  expect(xargs({ action: 'key', text: 'Enter cmd+a  Page_Down' })).toEqual(['key', '--delay', '20', 'Return', 'super+a', 'Page_Down']);
  expect(xargs({ action: 'hold_key', text: 'shift', duration: 1 })).toEqual(['keydown', 'shift', 'sleep', '1.000', 'keyup', 'shift']);
  expect(xargs({ action: 'type', text: 'hello world' })).toEqual(['type', '--delay', '12', '--', 'hello world']);
  expect(xargs({ action: 'cursor_position' })).toEqual([]);
  expect(xargs({ action: 'wait', duration: 2 })).toEqual([]);
});

test('typed text is one argv element after --, whatever it holds', () => {
  const nasty = `--help; $(rm -rf /) \`id\` "quoted" 'single' \\ | & > /etc/x\nnext line -- --sync`;
  const x = xargs({ action: 'type', text: nasty });
  expect(x).toEqual(['type', '--delay', '12', '--', nasty]);
  // and the script itself never changes with the input
  expect(planAction({ action: 'type', text: nasty }).argv[2]).toBe(GUEST_SCRIPT);
  expect(GUEST_SCRIPT).not.toContain('eval');
  expect(GUEST_SCRIPT).toContain('xdotool "$@"');
});

const refused = (b: unknown, msg: RegExp) => {
  let e: unknown;
  try { planAction(ComputerActionBody.parse(b)); } catch (x) { e = x; }
  expect(e, JSON.stringify(b)).toBeDefined();
  expect(String((e as Error).message ?? e)).toMatch(msg);
};

test('bad input is refused before anything runs', () => {
  refused({ action: 'rm' }, /action|Invalid/i);
  refused({ action: 'left_click', coordinate: [-1, 5] }, /0|small|>=/i);
  refused({ action: 'left_click', coordinate: [1.5, 5] }, /int/i);
  refused({ action: 'left_click', coordinate: [99999, 5] }, /7680|big|<=/i);
  refused({ action: 'left_click', coordinate: [1] }, /./);
  refused({ action: 'left_click', cmd: 'x' }, /unrecognized|cmd/i);
  refused({ action: 'mouse_move' }, /coordinate is required/);
  refused({ action: 'left_click_drag', coordinate: [1, 1] }, /start_coordinate is required/);
  refused({ action: 'scroll' }, /scroll_direction is required/);
  refused({ action: 'scroll', scroll_direction: 'down', scroll_amount: 0 }, /./);
  refused({ action: 'key' }, /text is required/);
  refused({ action: 'key', text: '--clearmodifiers' }, /not a key combination/);
  refused({ action: 'key', text: '-' }, /not a key combination/);
  refused({ action: 'key', text: 'ctrl+' }, /not a key combination/);
  refused({ action: 'key', text: 'ctrl+;' }, /not a key combination/);
  refused({ action: 'key', text: 'a$(id)' }, /not a key combination/);
  refused({ action: 'key', text: Array(17).fill('a').join(' ') }, /at most 16/);
  refused({ action: 'hold_key', text: 'a' }, /duration is required/);
  refused({ action: 'hold_key', text: 'a', duration: 31 }, /./);
  refused({ action: 'wait' }, /duration is required/);
  refused({ action: 'type' }, /text is required/);
  refused({ action: 'type', text: '' }, /text is required/);
  refused({ action: 'type', text: 'a\0b' }, /NUL/);
  refused({ action: 'type', text: 'x'.repeat(MAX_TYPE_CHARS + 1) }, /./);
  refused({ action: 'left_click', text: 'ctrl+x' }, /not a modifier list/);
  refused({ action: 'left_click', text: '--sync' }, /not a modifier list/);
  refused({ action: 'type', text: 'a', coordinate: [1, 1] }, /coordinate is not used by type/);
  refused({ action: 'cursor_position', screenshot: true }, /not used by cursor_position/);
  refused({ action: 'screenshot', text: 'a' }, /text is not used by screenshot/);
});

test('validation errors are ComputerInputError, so the route answers 400 with the message', () => {
  expect(() => parseKeyCombos('$x')).toThrow(ComputerInputError);
  expect(() => planAction({ action: 'mouse_move' })).toThrow(ComputerInputError);
});

test('timeouts cover the action and the screenshot', () => {
  expect(planAction({ action: 'left_click', screenshot: false }).timeoutMs).toBe(15_000);
  expect(planAction({ action: 'left_click' }).timeoutMs).toBe(15_000 + 300 + 5_000);
  expect(planAction({ action: 'wait', duration: 10 }).timeoutMs).toBe(15_000 + 10_000 + 10_000 + 5_000);
  expect(planAction({ action: 'type', text: 'x'.repeat(MAX_TYPE_CHARS), screenshot: false }).timeoutMs).toBe(15_000 + MAX_TYPE_CHARS * 16);
});

const PNG_B64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x66, 0x61, 0x6b, 0x65]).toString('base64');

test('the guest answer reads back as cursor, display and screenshot', () => {
  const shot = parseReply('shot', false, { ok: true, exit_code: 0, stdout: `X=12\nY=34\n1280 800\n${PNG_B64}` });
  expect(shot).toEqual({ ok: true, reply: { cursor: { x: 12, y: 34 }, display: { width: 1280, height: 800 },
    screenshot: { type: 'image/png', data: PNG_B64, bytes: 12 } } });
  expect(parseReply('pos', false, { ok: true, exit_code: 0, stdout: 'X=1\nY=2\n' })).toEqual({ ok: true, reply: { cursor: { x: 1, y: 2 } } });
});

test('the guest\'s failures read back as clear errors', () => {
  const noDisplay = parseReply('shot', false, { ok: false, exit_code: EXIT_NO_DISPLAY, stderr: 'no X display :1' });
  expect(noDisplay).toMatchObject({ ok: false, status: 409, code: 'desktop_unavailable' });
  expect((noDisplay as { error: string }).error).toContain('pt-desktop');
  expect(parseReply('shot', false, { ok: false, exit_code: EXIT_NO_TOOLS })).toMatchObject({ status: 409, code: 'desktop_unavailable' });
  expect(parseReply('pos', false, { ok: false, exit_code: EXIT_ACTION_FAILED, stderr: 'boom' })).toMatchObject({ status: 422, code: 'computer_action_failed' });
  expect(parseReply('shot', false, { ok: false, exit_code: EXIT_SCREENSHOT_FAILED })).toMatchObject({ status: 502, code: 'screenshot_failed' });
  expect(parseReply('shot', false, null)).toMatchObject({ status: 502, code: 'exec_failed' });
  expect(parseReply('shot', false, { ok: true, exit_code: 0, stdout: 'X=1\nY=2\n' })).toMatchObject({ status: 502, code: 'screenshot_failed' });
  expect(parseReply('shot', false, { ok: true, exit_code: 0, stdout: 'garbage' })).toMatchObject({ status: 502 });
});

test('a done action whose screenshot failed is not an error, so nobody repeats the click', () => {
  for (const r of [
    { ok: false, exit_code: EXIT_SCREENSHOT_FAILED, stdout: 'X=12\nY=34\n1280 800\n', stderr: 'scrot: no memory' },
    { ok: false, exit_code: 1, stdout: `X=12\nY=34\n1280 800\n${PNG_B64}` }, // base64 stopped half way
    { ok: true, exit_code: 0, stdout: 'X=12\nY=34\n1280 800\n' },
  ]) {
    const out = parseReply('shot', true, r);
    expect(out).toEqual({ ok: true, reply: { cursor: { x: 12, y: 34 }, screenshot_error: expect.any(String) } });
    expect(parseReply('shot', false, r)).toMatchObject({ ok: false, status: 502, code: 'screenshot_failed' });
  }
  expect(planAction({ action: 'left_click' }).input).toBe(true);
  for (const action of ['screenshot', 'cursor_position'] as const) expect(planAction({ action }).input).toBe(false);
  expect(planAction({ action: 'wait', duration: 1 }).input).toBe(false);
});

test('an input with no proof that it was done says so, a refused one does not', () => {
  const text = (o: ReturnType<typeof parseReply>) => (o as { error: string }).error;
  for (const r of [null, { ok: false, exit_code: 124, stdout: '' }, { ok: true, exit_code: 0, stdout: '' }]) {
    expect(text(parseReply('shot', true, r))).toContain('may have been done');
    expect(text(parseReply('shot', false, r))).not.toContain('may have been done');
  }
  expect(text(parseReply('shot', true, { ok: false, exit_code: EXIT_ACTION_FAILED }))).not.toContain('may have been done');
});

test('a machine with no X display :1 gets exit 90 from the real script', () => {
  if (existsSync('/tmp/.X11-unix/X1')) return; // this box has a display :1; the parse test above covers the code
  const p = Bun.spawnSync(planScreenshot().argv, { stdout: 'pipe', stderr: 'pipe' });
  expect(p.exitCode).toBe(EXIT_NO_DISPLAY);
});

test('computer routes are gated like /exec: refused on a cell and on a sealed browser', () => {
  for (const p of ['/sbx_A/computer/action', '/sbx_A/computer/screenshot']) {
    expect(runtimeRefusal(p, 'cell')?.status, p).toBe(501);
    expect(runtimeRefusal(p, 'microvm'), p).toBeNull();
    expect(sealedRouteFor('POST', p), p).toBe('driving its screen');
  }
});
