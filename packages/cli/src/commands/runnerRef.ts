// The GitHub job or run a `pt runner` command was given: a plain id, or a URL whose repository and run are then
// checked against what the API answered, so a stale or edited URL never shows another repository's job.
import { CliError } from '../context';
import { termSafe } from '../output';

export type RunnerRef = { job?: number; run?: number; attempt?: number; repo?: string };

const id = (s: string | null | undefined) => (s && /^\d+$/.test(s) && Number.isSafeInteger(Number(s)) && Number(s) > 0 ? Number(s) : undefined);

function parseUrl(s: string, webUrl: string): RunnerRef | null {
  let u: URL, web = '';
  try { u = new URL(s); } catch { return null; }
  try { web = new URL(webUrl).origin; } catch { /* no dashboard address */ }
  if (u.username || u.password) return null;
  if (u.origin === 'https://github.com') {
    const m = /^\/([\w.-]+\/[\w.-]+)\/actions\/runs\/(\d+)(?:\/job\/(\d+)|\/attempts\/(\d+))?\/?$/.exec(u.pathname);
    const run = id(m?.[2]);
    if (!m || !run || (m[3] && !id(m[3])) || (m[4] && !id(m[4]))) return null;
    return { repo: m[1], run, job: id(m[3]), attempt: id(m[4]) };
  }
  const job = id(u.searchParams.get('job'));
  if (u.origin !== web || !/^\/dashboard(\/|$)/.test(u.pathname) || !job) return null;
  // An empty run id (an unset variable in a script) is a wrong one, not a URL without a run.
  const run = /\/runs\/([^/]*)/.exec(u.pathname)?.[1];
  return run !== undefined && !id(run) ? null : { job, run: id(run) };
}

/** A job: its id, its GitHub URL (…/actions/runs/<run>/job/<job>), or this profile's dashboard with ?job=<id>. */
export function parseJobRef(arg: string, webUrl: string): RunnerRef | null {
  const s = arg.trim();
  const ref = /^\d+$/.test(s) ? { job: id(s) } : parseUrl(s, webUrl);
  return ref?.job ? ref : null;
}

/** A run: its id, or the URL of the run, of one of its attempts or of one of its jobs. */
export function parseRunRef(arg: string, webUrl: string): RunnerRef | null {
  const s = arg.trim();
  const ref = /^\d+$/.test(s) ? { run: id(s) } : parseUrl(s, webUrl);
  return ref?.run ? ref : null;
}

/** What was typed, without the parts of a URL that can hold a secret. */
const shown = (v: unknown) => termSafe(String(v).replace(/[?#][^]*$/, '').replace(/\/\/[^/]*@/, '//'));

/** parseJobRef for a command that needs a job: anything else is refused before a request. */
export function jobRef(v: unknown, webUrl: string): RunnerRef & { job: number } {
  const ref = parseJobRef(String(v), webUrl);
  if (!ref) throw new CliError(`${shown(v)} is not a GitHub job id or job URL (https://github.com/<owner>/<repo>/actions/runs/<run>/job/<job>)`, '`pt runner runs <run>` lists the jobs of a run');
  return ref as RunnerRef & { job: number };
}

export function runRef(v: unknown, webUrl: string): RunnerRef & { run: number } {
  const ref = parseRunRef(String(v), webUrl);
  if (!ref) throw new CliError(`${shown(v)} is not a GitHub run id or run URL (https://github.com/<owner>/<repo>/actions/runs/<run>)`);
  return ref as RunnerRef & { run: number };
}

/** Refuse an answer that is not what the URL names. */
export function checkRef(ref: RunnerRef, got: { repo?: unknown; run_id?: unknown }): void {
  const what = ref.job ? `job ${ref.job}` : `run ${ref.run}`;
  if (ref.repo && String(got.repo).toLowerCase() !== ref.repo.toLowerCase()) {
    throw new CliError(`${what} is on record in ${termSafe(got.repo)}, not in ${ref.repo} as the URL says`, `for a renamed repository, pass the id alone: ${ref.job ?? ref.run}`);
  }
  if (ref.job && ref.run && got.run_id !== undefined && Number(got.run_id) !== ref.run) {
    throw new CliError(`${what} is on record in run ${termSafe(got.run_id)}, not in run ${ref.run} as the URL says`);
  }
}

/** A flag's whole number. Decimal digits only: Number() also reads 0x10 and 1e1. */
export function wholeNumber(flag: string, v: unknown, min: number, max: number): number {
  const s = String(v), n = Number(s);
  if (!/^\d+$/.test(s) || n < min || n > max) throw new CliError(`${flag} must be ${min} to ${max}`);
  return n;
}
