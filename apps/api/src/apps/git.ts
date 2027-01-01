// Which commit a git source means right now.
//
// Read when a deploy is queued, so that what is built is what the user asked
// for at that moment, however long the deploy waits and however far the branch
// moves. It asks the repository itself (the ref advertisement every git server
// answers, `git ls-remote`), so it works with any host and needs no API quota.
//
// The URL is a tenant's, dialled from the control plane: the address is vetted
// and pinned by the same guard webhooks use (webhookEmitter.ts), on every hop.
import { callGitHub } from '../github/client';
import { assertDeliverableUrl } from '../webhookEmitter';
import { sourceAccess, type SourceAccess } from './platform';
import type { AppSource, DeployCommit } from './schema';

/** The source cannot be resolved: the caller's to fix (4xx) or the git host's (502). */
export class GitSourceError extends Error {
  constructor(public status: 400 | 502, public code: 'repo_not_found' | 'ref_not_found' | 'git_unreachable' | 'push_not_found', message: string) { super(message); }
}

const SHA = /^[0-9a-f]{40}$/;
const TIMEOUT_MS = 15_000;
/** A repository with a million refs advertises them all; the ones asked for come early. */
const READ_MAX = 64 * 1024 * 1024;

/** The ref advertisement's lines: pkt-line framing, decoded as it arrives. */
async function* pktLines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const text = new TextDecoder();
  let buf: Uint8Array = new Uint8Array(0);
  let read = 0;
  try {
    for (;;) {
      let at = 0;
      while (buf.length - at >= 4) {
        const len = parseInt(text.decode(buf.subarray(at, at + 4)), 16);
        if (!Number.isInteger(len)) throw new GitSourceError(400, 'repo_not_found', 'the address does not answer as a git repository');
        if (len < 4) { at += 4; continue; } // flush
        if (buf.length - at < len) break;
        yield text.decode(buf.subarray(at + 4, at + len)).replace(/\n$/, '');
        at += len;
      }
      const { done, value } = await reader.read();
      if (done || (read += value.length) > READ_MAX) return;
      const rest = buf.subarray(at);
      const next = new Uint8Array(rest.length + value.length);
      next.set(rest); next.set(value, rest.length);
      buf = next;
    }
  } finally { void reader.cancel().catch(() => {}); }
}

/** GET with the dialled address vetted and pinned, following a renamed repository's redirect. */
async function advertisement(repo: string, token: string | undefined, signal: AbortSignal): Promise<Response> {
  let url = new URL(`${repo.replace(/\/+$/, '')}/info/refs?service=git-upload-pack`);
  const origin = url.origin;
  for (let hop = 0; hop < 4; hop++) {
    const [addr] = await assertDeliverableUrl(url.toString()).catch(() => {
      throw new GitSourceError(400, 'repo_not_found', `${url.host} is not a public address this service can reach`);
    });
    const dial = new URL(url);
    const pinned = addr && /^[0-9a-f:.]+$/i.test(addr);
    if (pinned) dial.hostname = addr.includes(':') ? `[${addr}]` : addr;
    const res = await fetch(dial, {
      redirect: 'manual', signal,
      headers: {
        host: url.host, 'user-agent': 'git/platinum',
        // Only ever to the host it was given for.
        ...(token && url.origin === origin ? { authorization: `Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}` } : {}),
      },
      ...(pinned && url.protocol === 'https:' ? { tls: { serverName: url.hostname } } : {}),
    } as RequestInit);
    const to = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
    if (!to) return res;
    void res.body?.cancel().catch(() => {});
    url = new URL(to, url);
  }
  throw new GitSourceError(502, 'git_unreachable', 'the repository redirects too many times');
}

/** `ref` (a branch or a tag; blank = the default branch) as a commit. */
export async function readRef(repo: string, ref: string | undefined, token?: string): Promise<{ sha: string; branch: string | null }> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let res: Response;
  try { res = await advertisement(repo, token, signal); }
  catch (e: any) {
    if (e instanceof GitSourceError) throw e;
    throw new GitSourceError(502, 'git_unreachable', `the repository could not be reached: ${e?.name === 'TimeoutError' ? 'no answer in time' : String(e?.message ?? e).slice(0, 200)}`);
  }
  if (!res.ok || !res.body) {
    void res.body?.cancel().catch(() => {});
    if (res.status === 401 || res.status === 403 || res.status === 404) {
      throw new GitSourceError(400, 'repo_not_found', token ? 'the repository does not exist, or its token cannot read it' : 'the repository does not exist, or is private: connect GitHub or add a token');
    }
    throw new GitSourceError(502, 'git_unreachable', `the git server answered ${res.status}`);
  }
  let first = true, tag: string | null = null;
  try {
    for await (const line of pktLines(res.body)) {
      if (line.startsWith('#')) continue;
      const [head, caps = ''] = line.split('\0');
      const sha = head!.slice(0, 40), name = head!.slice(41);
      if (!SHA.test(sha)) throw new GitSourceError(400, 'repo_not_found', 'the address does not answer as a git repository');
      if (first) {
        first = false;
        if (/^0+$/.test(sha)) throw new GitSourceError(400, 'ref_not_found', 'the repository is empty');
        if (!ref) {
          if (name !== 'HEAD') throw new GitSourceError(400, 'ref_not_found', 'the repository has no default branch; name one');
          return { sha, branch: /(?:^| )symref=HEAD:refs\/heads\/(\S+)/.exec(caps)?.[1] ?? null };
        }
      }
      if (name === `refs/heads/${ref}`) return { sha, branch: ref! };
      // An annotated tag is followed by the commit it points at, as name^{}.
      if (name === `refs/tags/${ref}`) tag = sha;
      else if (name === `refs/tags/${ref}^{}`) return { sha, branch: null };
      else if (tag) break;
    }
  } catch (e: any) {
    if (e instanceof GitSourceError) throw e;
    throw new GitSourceError(502, 'git_unreachable', 'the repository stopped answering part way');
  }
  if (tag) return { sha: tag, branch: null };
  throw new GitSourceError(400, 'ref_not_found', first ? 'the repository is empty' : `the repository has no branch or tag named ${ref}`);
}

/**
 * The commit a deploy of `source` builds; null for a source that is not git. `known`: one whose message and author need
 * not be asked for, nor its repository if it names that. `until`: when to go on without what GitHub's API has not said.
 */
export async function resolveCommit(orgId: string, source: AppSource, known?: DeployCommit | null, until = Infinity): Promise<DeployCommit | null> {
  if (source.kind !== 'git') return null;
  const access = await sourceAccess(orgId, source);
  const at = source.ref && SHA.test(source.ref) ? { sha: source.ref, branch: null } : await readRef(source.repo, source.ref, access.token);
  if (known?.sha !== at.sha) return { ...at, ...await describe(source.repo, at.sha, access, until) };
  if (known.repo?.installationId === access.installationId) return known;
  return { ...known, repo: (await describe(source.repo, at.sha, access, until)).repo };
}

/** How long GitHub's API has to say more of a commit, in one request or two. */
const DESCRIBE_MS = 10_000;
/**
 * A commit's message and author, where the host has an API for it, and with an installation the repository it is in. Nice
 * to have: never fails a deploy, and what is not certain is left out.
 */
async function describe(repo: string, sha: string, { token, installationId }: SourceAccess, until: number): Promise<Pick<DeployCommit, 'message' | 'author' | 'repo'>> {
  const m = /^https?:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(repo);
  // Unauthenticated, the API's quota is one for the whole control plane: not worth spending here.
  if (!m || !token) return { message: null, author: null };
  const signal = AbortSignal.timeout(Math.max(0, Math.min(DESCRIBE_MS, until - Date.now())));
  const ask = (path: string) => callGitHub(path, token, { userAgent: 'Platinum-Apps', signal });
  const named = `/repos/${m[1]}/${m[2]}`;
  try {
    const id = installationId && (await ask(named).catch(() => null))?.id;
    // By its number, or the address could be another repository's by the second request.
    const c = await ask(`${id ? `/repositories/${id}` : named}/commits/${sha}`);
    return {
      message: String(c?.commit?.message ?? '').slice(0, 2000) || null, author: c?.author?.login ?? c?.commit?.author?.name ?? null,
      ...(installationId && id && c?.sha === sha ? { repo: { repositoryId: id, installationId } } : {}),
    };
  } catch { return { message: null, author: null }; }
}
