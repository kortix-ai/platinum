// What the API takes for CAPTCHA solving (browsers/captcha.ts), with no dependency beyond zod:
// the browsers route parses a create's `captcha` with it while the rest of captcha.ts loads only
// when a CAPTCHA route runs.

import { z } from 'zod';
import { CAPTCHA_TYPES } from './captchaSolver';

export type CaptchaMode = 'auto' | 'manual';
/** What a browser row keeps (browsers.captcha). Null = off. */
export type CaptchaSettings = {
  solve: CaptchaMode;
  max_solves?: number;
  max_spend_micros?: number;
  /** A custom proxy's address and credentials may go to the solver, for IP-bound CAPTCHAs. */
  share_custom_proxy?: boolean;
  /** A POST .../captcha/solve is running until then (epoch ms): the agent's manual pass may solve. */
  manual_until?: number;
  /** Exit moves the auto ladder asked for (captcha.ts moveCaptchaExit), kept or not, and first-page
   *  block recovery's switches (blockRecovery.ts). */
  exit_moves?: number;
  /** The last switch first-page block recovery made, until the agent reports the page after it. With the
   *  exit ladder (browserBlockLadder) it stays after the report (`open` false): `n` counts the switches made
   *  for its host, `ip` is the exit it switched to, `d` that a rung for the host went to the datacenter address. */
  recovery?: { host: string; route: 'direct' | 'residential'; key?: string; provider?: string; n?: number; open?: boolean; ip?: string; d?: boolean } | null;
  /** The auto ladder clicks a Cloudflare challenge page's checkbox (guest/captcha-agent.cjs, the click rung):
   *  set at create from captchaClickEnabled, never from a request, and never shown in a read. */
  click?: boolean;
  /** The auto ladder drags DataDome's "slide right" CAPTCHA itself (guest/captcha-agent.cjs, the slide rung):
   *  set at create from captchaSlideEnabled, never from a request, and never shown in a read. */
  slide?: boolean;
  /** The agent carries a solve whose page went away to the same widget on the tab's next page of the same host
   *  (guest/captcha-agent.cjs CARRY_TYPES): set at create from captchaCarryEnabled, never from a request, and never
   *  shown in a read. */
  carry?: boolean;
  /** The platform rung (guest/captcha-agent.cjs, browsers/platformAuto.ts): set at create from
   *  browserPlatformAutoEnabled for a browser with a fingerprint, no saved profile and no saved logins, never from a
   *  request, and never shown in a read. */
  platform_auto?: boolean;
};

/**
 * First-page block recovery's exit ladder (browserBlockLadder, blockRecovery.ts): at most `switches` exits for one
 * site, and at most `budgetMs` spent waiting on switches for it in all (each new exit raced and checked before the
 * browser's traffic uses it). The agent reads both from its config (captcha.ts agentConfig).
 */
export const RECOVER_LADDER = { switches: 3, budgetMs: 8_000 } as const;

/** The create's `captcha`. */
export const CaptchaBody = z.object({
  solve: z.enum(['auto', 'manual', 'off']),
  max_solves: z.number().int().min(1).max(100_000).optional(),
  max_spend_usd: z.number().min(0.001).max(10_000).optional(),
  share_custom_proxy: z.boolean().optional(),
}).strict();
export type CaptchaRequest = z.infer<typeof CaptchaBody>;

/** The row's settings for a create's body; null for "off". */
export function captchaSettingsFrom(b: CaptchaRequest | undefined): CaptchaSettings | null {
  if (!b || b.solve === 'off') return null;
  return {
    solve: b.solve,
    ...(b.max_solves !== undefined ? { max_solves: b.max_solves } : {}),
    ...(b.max_spend_usd !== undefined ? { max_spend_micros: Math.round(b.max_spend_usd * 1e6) } : {}),
    ...(b.share_custom_proxy ? { share_custom_proxy: true } : {}),
  };
}

/** POST /v1/browsers/:id/captcha/solve. */
export const ManualSolveBody = z.object({
  type: z.enum(CAPTCHA_TYPES).optional(),
  /** reCAPTCHA v3: the action the site asks its token for (grecaptcha.execute's). */
  action: z.string().min(1).max(200).optional(),
}).strict();
