// Computer use: drive a desktop sandbox (template `pt-desktop`) by screenshot,
// mouse and keyboard.
//
//     const sbx = await pt.sandboxes.create({ template: 'pt-desktop' });
//     const shot = await sbx.computer.screenshot();          // PNG, base64
//     await sbx.computer.click(640, 400);
//     await sbx.computer.type('hello');
//     await sbx.computer.key('Return');
//
// `action()` takes a computer-use model's tool input as it is
// ({ action: 'left_click', coordinate: [x, y] }, { action: 'key', text: 'ctrl+l' }, ...)
// and returns the cursor and, for every action but cursor_position, a screenshot
// taken after it: an agent loop passes the tool call through and hands the image back.

// Type-only: keeps this module out of a runtime import cycle with index.ts.
import type { Platinum } from './index.js';
import { resourceIdSegment } from './resource-id.js';

export type ComputerActionName =
  | 'screenshot' | 'cursor_position' | 'mouse_move'
  | 'left_click' | 'right_click' | 'middle_click' | 'double_click' | 'triple_click'
  | 'left_click_drag' | 'left_mouse_down' | 'left_mouse_up'
  | 'scroll' | 'key' | 'hold_key' | 'type' | 'wait';

/** One action, in the shape computer-use models emit as tool input. */
export interface ComputerAction {
  action: ComputerActionName;
  /** [x, y] in screen pixels. */
  coordinate?: [number, number];
  /** left_click_drag: where the drag starts. */
  start_coordinate?: [number, number];
  /** type: the text. key / hold_key: keysyms joined by '+' ("ctrl+l"), space-separated
   *  for a sequence. Clicks and scroll: modifiers to hold ("shift", "ctrl+shift"). */
  text?: string;
  scroll_direction?: 'up' | 'down' | 'left' | 'right';
  scroll_amount?: number;
  /** Seconds, for wait and hold_key. */
  duration?: number;
  /** Return a screenshot after the action (default true; never for cursor_position). */
  screenshot?: boolean;
  /** Milliseconds between the action and its screenshot (default 300). */
  settle_ms?: number;
}

export interface ComputerResult {
  action: ComputerActionName;
  cursor: { x: number; y: number };
  /** The screen's size, with a screenshot. */
  display?: { width: number; height: number };
  /** The screen after the action: a PNG, base64. */
  screenshot?: { type: 'image/png'; data: string; bytes: number };
  /** The action was done, but its screenshot failed: call screenshot() again, do not repeat the action. */
  screenshot_error?: string;
  duration_ms: number;
}

export interface ComputerCallOptions { signal?: AbortSignal; timeoutMs?: number }

/** `sbx.computer`: the desktop of a sandbox made from the `pt-desktop` template. */
export class SandboxComputer {
  constructor(private readonly client: Platinum, public readonly sandboxId: string) {}

  private get base(): string { return `/v1/sandboxes/${resourceIdSegment(this.sandboxId, 'sandbox id')}/computer`; }

  /** Run one action. 409 desktop_unavailable when the sandbox has no desktop. */
  async action(input: ComputerAction, opts?: ComputerCallOptions): Promise<ComputerResult> {
    // The server bounds every action well inside a minute (the longest is a 4000
    // character `type` or a 30 s wait plus its screenshot).
    return this.client.request<ComputerResult>('POST', `${this.base}/action`, input,
      { timeoutMs: opts?.timeoutMs ?? 120_000, signal: opts?.signal });
  }

  /** A screenshot of the whole screen. */
  async screenshot(opts?: ComputerCallOptions): Promise<ComputerResult & { screenshot: NonNullable<ComputerResult['screenshot']>; display: NonNullable<ComputerResult['display']> }> {
    return this.client.request('POST', `${this.base}/screenshot`, {}, { timeoutMs: opts?.timeoutMs ?? 60_000, signal: opts?.signal });
  }

  /** The screenshot's PNG bytes. */
  async screenshotPng(opts?: ComputerCallOptions): Promise<Uint8Array> {
    const r = await this.screenshot(opts);
    return Uint8Array.from(atob(r.screenshot.data), (c) => c.charCodeAt(0));
  }

  click(x: number, y: number, opts?: { button?: 'left' | 'right' | 'middle'; double?: boolean; modifiers?: string; screenshot?: boolean }): Promise<ComputerResult> {
    const action: ComputerActionName = opts?.double ? 'double_click'
      : opts?.button === 'right' ? 'right_click' : opts?.button === 'middle' ? 'middle_click' : 'left_click';
    return this.action({ action, coordinate: [x, y], text: opts?.modifiers, screenshot: opts?.screenshot });
  }
  moveMouse(x: number, y: number, opts?: { screenshot?: boolean }): Promise<ComputerResult> {
    return this.action({ action: 'mouse_move', coordinate: [x, y], screenshot: opts?.screenshot });
  }
  drag(from: [number, number], to: [number, number], opts?: { screenshot?: boolean }): Promise<ComputerResult> {
    return this.action({ action: 'left_click_drag', start_coordinate: from, coordinate: to, screenshot: opts?.screenshot });
  }
  scroll(direction: 'up' | 'down' | 'left' | 'right', amount = 3, opts?: { at?: [number, number]; screenshot?: boolean }): Promise<ComputerResult> {
    return this.action({ action: 'scroll', scroll_direction: direction, scroll_amount: amount, coordinate: opts?.at, screenshot: opts?.screenshot });
  }
  /** Type text as keystrokes (at most 4000 characters a call). */
  type(text: string, opts?: { screenshot?: boolean }): Promise<ComputerResult> {
    return this.action({ action: 'type', text, screenshot: opts?.screenshot });
  }
  /** Press keys: "Return", "ctrl+l", "ctrl+a Delete". */
  key(keys: string, opts?: { screenshot?: boolean }): Promise<ComputerResult> {
    return this.action({ action: 'key', text: keys, screenshot: opts?.screenshot });
  }
  async cursorPosition(): Promise<{ x: number; y: number }> {
    return (await this.action({ action: 'cursor_position' })).cursor;
  }
}
