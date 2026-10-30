// /ptxp/releases/… — ptxp releases for signed-in users of orgs with PTXP
// enabled: `ptxp update`'s, box setup's (ptxp setup.rs RELEASE_BASE) and the
// installer's base when it is given a key. The layout is ptxp/DESIGN.md
// "Releases":
//
//   /ptxp/releases/latest                              the newest version, as text
//   /ptxp/releases/ptxp-v<version>/ptxp-<target>.tar.gz[.sha256]
//   /ptxp/releases/ptxp-v<version>/SHA256SUMS
//
// PTXP is a feature flag: nothing here is public. Every request carries the
// caller's Platinum key (`authorization: Bearer …`), which the API checks
// (/v1/auth/me): signed in, and its org has PTXP (`features.ptxpEnabled`).
// The files are the GitHub release assets of tag ptxp-v<version> in the
// private repository, fetched here with a server-side read-only token
// (PTXP_RELEASES_GITHUB_TOKEN) and passed through; the token never reaches
// the client. Nothing is cached where another caller could read it.
import { API_ORIGIN } from '../../../../lib/site';
import { linkAccess, linkToken } from '../../../../lib/ptxp-access';

const REPO = process.env.PTXP_RELEASES_REPO ?? 'kortix-ai/platinum';
const VERSION = /^ptxp-v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const ASSET = /^(?:ptxp-[a-z0-9_]+-[a-z0-9_]+-[a-z0-9_]+(?:-[a-z0-9_]+)?\.tar\.gz(?:\.sha256)?|SHA256SUMS)$/;
const PRIVATE = 'private, no-store';

export const dynamic = 'force-dynamic';

function gh(path: string, accept = 'application/vnd.github+json'): Promise<Response> {
  const token = process.env.PTXP_RELEASES_GITHUB_TOKEN;
  return fetch(`https://api.github.com${path}`, {
    headers: {
      accept,
      'x-github-api-version': '2022-11-28',
      'user-agent': 'platinum.dev ptxp releases',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    redirect: 'follow',
    cache: 'no-store',
  });
}

function text(status: number, body: string): Response {
  return new Response(body.endsWith('\n') ? body : `${body}\n`, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': PRIVATE, vary: 'authorization' },
  });
}

/** null when the caller may have releases, else the refusal. */
async function refused(req: Request): Promise<Response | null> {
  const auth = req.headers.get('authorization') ?? '';
  // An agent link (the installer run from the move runbook): checked by the
  // control plane like the proxy does; it opens downloads, nothing more.
  const link = linkToken(new URL(req.url), req.headers);
  if (link) return (await linkAccess(link, { api: process.env.PTXP_RELEASES_API_ORIGIN ?? API_ORIGIN })) ? null : text(401, 'this agent link is not valid any more: copy a new one from platinum.dev/ptxp/docs');
  if (!/^Bearer \S+$/.test(auth)) return text(401, 'ptxp releases need your Platinum key: ptxp login (or PLATINUM_API_KEY)');
  let r: Response;
  try {
    r = await fetch(`${process.env.PTXP_RELEASES_API_ORIGIN ?? API_ORIGIN}/v1/auth/me`, {
      headers: { authorization: auth, accept: 'application/json', 'user-agent': 'platinum.dev ptxp releases' },
      cache: 'no-store',
    });
  } catch {
    return text(503, 'could not check your Platinum key; try again');
  }
  if (r.status === 401 || r.status === 403) return text(401, 'your Platinum key was not accepted: ptxp login');
  if (!r.ok) return text(503, 'could not check your Platinum key; try again');
  const me = (await r.json().catch(() => null)) as { features?: { ptxpEnabled?: boolean } } | null;
  if (me?.features?.ptxpEnabled !== true) return text(403, 'PTXP is not enabled for your organization');
  return null;
}

type Release = { tag_name: string; prerelease: boolean; draft: boolean; assets: { id: number; name: string; size: number }[] };

async function latest(): Promise<Response> {
  const r = await gh(`/repos/${REPO}/releases?per_page=100`);
  if (!r.ok) return text(503, 'ptxp releases are not reachable right now; try again, or pick one with --version');
  const rows = (await r.json()) as Release[];
  const newest = rows.find((x) => !x.draft && !x.prerelease && VERSION.test(x.tag_name));
  if (!newest) return text(404, 'no ptxp release yet');
  return text(200, newest.tag_name.replace(/^ptxp-v/, ''));
}

async function asset(tag: string, name: string): Promise<Response> {
  const r = await gh(`/repos/${REPO}/releases/tags/${encodeURIComponent(tag)}`);
  if (r.status === 404) return text(404, `no release ${tag}`);
  if (!r.ok) return text(503, 'ptxp releases are not reachable right now; try again');
  const rel = (await r.json()) as Release;
  const a = rel.assets.find((x) => x.name === name);
  if (!a) return text(404, `${tag} has no ${name}`);
  const body = await gh(`/repos/${REPO}/releases/assets/${a.id}`, 'application/octet-stream');
  if (!body.ok || !body.body) return text(503, `could not fetch ${name}; try again`);
  return new Response(body.body, {
    headers: {
      'content-type': name.endsWith('.tar.gz') ? 'application/gzip' : 'text/plain; charset=utf-8',
      'content-length': String(a.size),
      'cache-control': PRIVATE,
      vary: 'authorization',
    },
  });
}

export async function GET(req: Request, ctx: { params: Promise<{ path: string[] }> }) {
  const { path } = await ctx.params;
  const isLatest = path.length === 1 && path[0] === 'latest';
  const isAsset = path.length === 2 && VERSION.test(path[0]) && ASSET.test(path[1]);
  if (!isLatest && !isAsset) return text(404, 'not a ptxp release file');
  const no = await refused(req);
  if (no) return no;
  if (!process.env.PTXP_RELEASES_GITHUB_TOKEN) return text(503, 'ptxp releases are not configured on this deployment');
  return isLatest ? latest() : asset(path[0], path[1]);
}
