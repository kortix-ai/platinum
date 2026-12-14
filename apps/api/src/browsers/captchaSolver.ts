// The CAPTCHA solver's adapter: the one place that speaks the solver service's API
// (createTask / getTaskResult / getBalance, JSON over HTTPS with the account key in the body).
// Nothing outside this file knows which service it is: the env names are generic
// (PT_CAPTCHA_SOLVER_KEY, PT_CAPTCHA_SOLVER_URL, encrypted in the env profiles), the errors are
// mapped to Platinum's own codes, and no field, event or log line carries the service's name.
//
// A token task is asynchronous: createTask answers a task id, and getTaskResult is asked until
// the task is `ready` (with its solution) or failed. The service keeps a result for 5 minutes and
// answers at most 120 asks per task. It charges for a solved task only.
//
// Types and what the service needs for each (the guest's agent reads them off the page,
// guest/captcha-agent.cjs DETECT):
//   recaptcha_v2          page URL, sitekey; invisible; enterprise (+ the anchor's `s`)
//   recaptcha_v3          page URL, sitekey, the action (manual only: only the site knows it)
//   turnstile             page URL, sitekey; action and cdata when the widget names them
//   cloudflare_challenge  page URL and a proxy (required: the clearance is bound to the IP and the
//                         User-Agent it was earned with), the browser's User-Agent
//   aws_waf               page URL; the captcha page's key, iv, context and challenge script
//   geetest               page URL; v3: gt + challenge, v4: captcha_id
// Proxy: IP-bound types go through a proxy of the customer's own when they shared it
// (captcha.ts solverExitFor), never through a managed exit; every other type is solved proxyless.

export const CAPTCHA_TYPES = ['recaptcha_v2', 'recaptcha_v3', 'turnstile', 'cloudflare_challenge', 'aws_waf', 'geetest'] as const;
export type CaptchaType = (typeof CAPTCHA_TYPES)[number];

/** Clearances that only hold from the IP (and User-Agent) they were earned with. */
export const IP_BOUND_TYPES: ReadonlySet<CaptchaType> = new Set(['cloudflare_challenge', 'aws_waf']);
/** Types the service cannot solve without a proxy at all. */
export const NEEDS_PROXY: ReadonlySet<CaptchaType> = new Set(['cloudflare_challenge']);

/** What the agent found, as the control plane takes it (captcha.ts ChallengeBody checks it). */
export type Challenge = {
  type: CaptchaType; url: string; sitekey?: string; invisible?: boolean; enterprise?: boolean; s?: string;
  action?: string; cdata?: string; user_agent?: string;
  aws_key?: string; aws_iv?: string; aws_context?: string; aws_challenge_js?: string;
  version?: 3 | 4; gt?: string; challenge?: string; captcha_id?: string;
};

/** What the agent puts in the page. */
export type Solution = {
  token?: string;
  cookies?: Array<{ name: string; value: string; domain?: string }>;
  user_agent?: string;
  // GeeTest v3
  challenge?: string; validate?: string; seccode?: string;
  // GeeTest v4
  captcha_id?: string; lot_number?: string; pass_token?: string; gen_time?: string; captcha_output?: string;
};

/** Platinum's own codes for what went wrong (never the service's). */
export type SolverCode =
  | 'solver_unavailable'     // the service is down, refused the key, rate-limited us
  | 'solver_out_of_balance'  // the account cannot pay for a task
  | 'captcha_unsolvable'     // the service tried and could not
  | 'captcha_unsupported'    // the service does not take this CAPTCHA (its data, its sitekey)
  | 'exit_banned'            // the site refused the exit the service solved through
  | 'solver_timeout';        // no answer in time, or the task expired

export class SolverError extends Error {
  constructor(readonly code: SolverCode, message: string) { super(message); this.name = 'SolverError'; }
}

const CODES: Record<string, SolverCode> = {
  ERROR_ZERO_BALANCE: 'solver_out_of_balance',
  ERROR_SETTLEMENT_FAILED: 'solver_out_of_balance',
  ERROR_KEY_DENIED_ACCESS: 'solver_unavailable',
  ERROR_SERVICE_UNAVALIABLE: 'solver_unavailable',
  ERROR_SERVICE_UNAVAILABLE: 'solver_unavailable',
  ERROR_RATE_LIMIT: 'solver_unavailable',
  ERROR_IP_BANNED: 'solver_unavailable',
  ERROR_KEY_TEMP_BLOCKED: 'solver_unavailable',
  ERROR_BAD_REQUEST: 'solver_unavailable',
  ERROR_CAPTCHA_UNSOLVABLE: 'captcha_unsolvable',
  ERROR_UNKNOWN_QUESTION: 'captcha_unsolvable',
  ERROR_INVALID_TASK_DATA: 'captcha_unsupported',
  ERROR_TASK_NOT_SUPPORTED: 'captcha_unsupported',
  ERROR_INVALID_IMAGE: 'captcha_unsupported',
  ERROR_PARSE_IMAGE_FAIL: 'captcha_unsupported',
  ERROR_PROXY_BANNED: 'exit_banned',
  ERROR_TASK_TIMEOUT: 'solver_timeout',
  ERROR_TASKID_INVALID: 'solver_timeout',
};
/** The service's error code, as ours. Unknown codes read as the service being unavailable. */
export const solverCode = (raw: unknown): SolverCode => CODES[String(raw)] ?? 'solver_unavailable';

export const solverConfigured = (): boolean =>
  !!process.env.PT_CAPTCHA_SOLVER_KEY?.trim() && !!process.env.PT_CAPTCHA_SOLVER_URL?.trim();

type Fetch = (url: string, init: RequestInit) => Promise<Response>;
let fetchImpl: Fetch = (url, init) => fetch(url, init);
/** Test-only: the HTTP the adapter speaks through. */
export function __setSolverFetchForTests(f: Fetch | null): void { fetchImpl = f ?? ((url, init) => fetch(url, init)); }

/** One call of the service. Never logs or throws the key. */
async function call(path: string, body: Record<string, unknown>, timeoutMs = 15_000): Promise<any> {
  const key = process.env.PT_CAPTCHA_SOLVER_KEY?.trim();
  const base = process.env.PT_CAPTCHA_SOLVER_URL?.trim();
  if (!key || !base) throw new SolverError('solver_unavailable', 'CAPTCHA solving is not set up on this installation');
  let r: Response;
  try {
    r = await fetchImpl(base.replace(/\/+$/, '') + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'platinum-captcha/1' },
      body: JSON.stringify({ clientKey: key, ...body }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new SolverError('solver_unavailable', `the solver did not answer (${(e as Error).name === 'TimeoutError' ? 'timeout' : 'network'})`);
  }
  let j: any = null;
  try { j = await r.json(); } catch { /* below */ }
  if (!j || typeof j !== 'object') throw new SolverError('solver_unavailable', `the solver answered ${r.status} without JSON`);
  if (j.errorId) throw new SolverError(solverCode(j.errorCode), describe(j.errorCode));
  return j;
}

/** A short, generic reason (the service's own text can name it). */
function describe(raw: unknown): string {
  switch (solverCode(raw)) {
    case 'solver_out_of_balance': return 'the solver is out of balance';
    case 'captcha_unsolvable': return 'the solver could not solve this CAPTCHA';
    case 'captcha_unsupported': return 'the solver does not take this CAPTCHA';
    case 'exit_banned': return 'the site refused the exit the solver went through';
    case 'solver_timeout': return 'the solver took too long';
    default: return 'the solver is unavailable';
  }
}

/** The service's task for a challenge. `proxy` is a proxy URL (scheme://user:pass@host:port) or null. */
export function taskFor(ch: Challenge, proxy: string | null): Record<string, unknown> {
  const p = proxy ? { proxy } : {};
  switch (ch.type) {
    case 'recaptcha_v2': {
      const type = ch.enterprise ? (proxy ? 'ReCaptchaV2EnterpriseTask' : 'ReCaptchaV2EnterpriseTaskProxyLess')
        : (proxy ? 'ReCaptchaV2Task' : 'ReCaptchaV2TaskProxyLess');
      return { type, websiteURL: ch.url, websiteKey: ch.sitekey, ...(ch.invisible ? { isInvisible: true } : {}),
        ...(ch.s ? (ch.enterprise ? { enterprisePayload: { s: ch.s } } : { recaptchaDataSValue: ch.s }) : {}),
        ...(ch.action ? { pageAction: ch.action } : {}), ...p };
    }
    case 'recaptcha_v3': {
      const type = ch.enterprise ? (proxy ? 'ReCaptchaV3EnterpriseTask' : 'ReCaptchaV3EnterpriseTaskProxyLess')
        : (proxy ? 'ReCaptchaV3Task' : 'ReCaptchaV3TaskProxyLess');
      return { type, websiteURL: ch.url, websiteKey: ch.sitekey, pageAction: ch.action || 'verify', ...p };
    }
    case 'turnstile': {
      const metadata = { ...(ch.action ? { action: ch.action } : {}), ...(ch.cdata ? { cdata: ch.cdata } : {}) };
      return { type: 'AntiTurnstileTaskProxyLess', websiteURL: ch.url, websiteKey: ch.sitekey,
        ...(Object.keys(metadata).length ? { metadata } : {}) };
    }
    case 'cloudflare_challenge':
      return { type: 'AntiCloudflareTask', websiteURL: ch.url, ...p, ...(ch.user_agent ? { userAgent: ch.user_agent } : {}) };
    case 'aws_waf':
      return { type: proxy ? 'AntiAwsWafTask' : 'AntiAwsWafTaskProxyLess', websiteURL: ch.url,
        ...(ch.aws_key ? { awsKey: ch.aws_key, awsIv: ch.aws_iv, awsContext: ch.aws_context } : {}),
        ...(ch.aws_challenge_js ? { awsChallengeJS: ch.aws_challenge_js } : {}), ...p };
    case 'geetest':
      return ch.version === 4 || ch.captcha_id
        ? { type: 'GeeTestTaskProxyLess', websiteURL: ch.url, captchaId: ch.captcha_id }
        : { type: 'GeeTestTaskProxyLess', websiteURL: ch.url, gt: ch.gt, challenge: ch.challenge };
  }
}

/** The service's solution, as the agent takes it. */
export function solutionOf(type: CaptchaType, s: any): Solution {
  if (!s || typeof s !== 'object') throw new SolverError('solver_unavailable', 'the solver answered no solution');
  switch (type) {
    case 'recaptcha_v2': case 'recaptcha_v3':
      return { token: String(s.gRecaptchaResponse ?? ''), ...(s.userAgent ? { user_agent: String(s.userAgent) } : {}) };
    case 'turnstile':
      return { token: String(s.token ?? ''), ...(s.userAgent ? { user_agent: String(s.userAgent) } : {}) };
    case 'cloudflare_challenge':
      return { cookies: [{ name: 'cf_clearance', value: String(s.cookies?.cf_clearance ?? s.token ?? '') }],
        ...(s.userAgent ? { user_agent: String(s.userAgent) } : {}) };
    case 'aws_waf':
      return { cookies: [{ name: 'aws-waf-token', value: String(s.cookie ?? '').replace(/^aws-waf-token=/, '').split(';')[0] }] };
    case 'geetest': {
      const pick = (k: string) => (s[k] === undefined ? {} : { [k]: String(s[k]) });
      return { ...pick('challenge'), ...pick('validate'), ...pick('seccode'), ...pick('captcha_id'), ...pick('lot_number'),
        ...pick('pass_token'), ...pick('gen_time'), ...pick('captcha_output') };
    }
  }
}

/** A task the service took. `solution` when it answered at once (some types do). */
export async function createTask(ch: Challenge, proxy: string | null): Promise<{ taskId: string; solution?: Solution }> {
  const j = await call('/createTask', { task: taskFor(ch, proxy) });
  if (j.status === 'ready' && j.solution) return { taskId: String(j.taskId ?? ''), solution: solutionOf(ch.type, j.solution) };
  if (!j.taskId) throw new SolverError('solver_unavailable', 'the solver answered no task id');
  return { taskId: String(j.taskId) };
}

export type TaskState = { status: 'processing' } | { status: 'ready'; solution: Solution } | { status: 'failed'; code: SolverCode; error: string };

/** Where a task is. A failure the service reports is a `failed` state, never a throw. */
export async function taskResult(type: CaptchaType, taskId: string): Promise<TaskState> {
  try {
    const j = await call('/getTaskResult', { taskId });
    if (j.status === 'ready') return { status: 'ready', solution: solutionOf(type, j.solution) };
    if (j.status === 'failed') return { status: 'failed', code: 'captcha_unsolvable', error: 'the solver could not solve this CAPTCHA' };
    return { status: 'processing' };
  } catch (e) {
    if (e instanceof SolverError && e.code !== 'solver_unavailable') return { status: 'failed', code: e.code, error: e.message };
    throw e;
  }
}

/** The account's balance in USD. */
export async function solverBalance(): Promise<number> {
  const j = await call('/getBalance', {}, 10_000);
  const b = Number(j.balance);
  if (!Number.isFinite(b)) throw new SolverError('solver_unavailable', 'the solver answered no balance');
  return b;
}

/** The key's price-table entry for a challenge: enterprise reCAPTCHA is priced on its own. */
export const priceKey = (ch: Pick<Challenge, 'type' | 'enterprise'>): string =>
  (ch.type === 'recaptcha_v2' || ch.type === 'recaptcha_v3') && ch.enterprise ? `${ch.type}_enterprise` : ch.type;

/** µ$ per solve, the service's list price (pricing.captcha_solve_micros's default). */
export const DEFAULT_SOLVE_MICROS: Readonly<Record<string, number>> = {
  recaptcha_v2: 800, recaptcha_v2_enterprise: 1000,
  recaptcha_v3: 1000, recaptcha_v3_enterprise: 3000,
  turnstile: 1200, cloudflare_challenge: 1200,
  aws_waf: 2000, geetest: 1200,
};
