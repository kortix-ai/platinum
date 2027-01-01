// Git warm cache: whether a checkout may have a repository's mirror.
//
// The mirror is fetched with the GitHub App installation's token, which reads
// every branch of the repository whatever the job may read. A job's own token
// carries the permissions its workflow gave it (`permissions: contents: none`
// leaves it unable to read the repository), and those permissions are not in
// GitHub's webhook or in anything the control plane records: they reach only
// the runner, inside the VM, which the cache does not trust.
//
// So the VM shows the token its checkout fetches with (actions/checkout's
// `http.<server>/.extraheader`, run-job.git.sh), and the cache asks GitHub
// whether that token can fetch that very repository: the git smart-HTTP
// ref advertisement, which answers 200 only to a token with contents: read.
// No token, a token that cannot, or no answer: no mirror.
import { FULL_NAME } from './gitmirror.ts';

/** The checkout's Authorization value, as actions/checkout sets it: `basic base64(x-access-token:<token>)`. */
export const CHECKOUT_AUTH = /^basic [A-Za-z0-9+/]{4,4096}={0,2}$/i;
/** The request header a VM forwards it in. */
export const CHECKOUT_HEADER = 'x-ci-git-authorization';

export interface CheckoutVerifier {
  /** True only when `authorization` can fetch repository `fullName`. */
  canRead(fullName: string, authorization: string): Promise<boolean>;
}

/** Asks the forge (GitHub by default) for the repository's git ref advertisement with the checkout's token. */
export class GitHubCheckoutVerifier implements CheckoutVerifier {
  constructor(private o: { upstream?: string; timeoutMs?: number } = {}) {}
  async canRead(fullName: string, authorization: string): Promise<boolean> {
    if (!FULL_NAME.test(fullName) || !CHECKOUT_AUTH.test(authorization)) return false;
    const base = (this.o.upstream || 'https://github.com').replace(/\/+$/, '');
    // A local path (development) cannot check a token: no.
    if (!/^https?:\/\//.test(base)) return false;
    try {
      const r = await fetch(`${base}/${fullName}.git/info/refs?service=git-upload-pack`, {
        headers: { authorization, 'git-protocol': 'version=2', 'user-agent': 'git/2 (platinum-runner-cache)' },
        signal: AbortSignal.timeout(this.o.timeoutMs ?? 10_000),
      });
      const ok = r.status === 200 && (r.headers.get('content-type') ?? '').startsWith('application/x-git-upload-pack-advertisement');
      await r.body?.cancel().catch(() => {});
      return ok;
    } catch {
      return false;
    }
  }
}
