// /ptxp/releases/… — the public home of ptxp releases, the installer's
// default base (ptxp/install.sh PTXP_DEFAULT_BASE) and box setup's
// (ptxp setup.rs RELEASE_BASE). The layout is ptxp/DESIGN.md "Releases":
//
//   /ptxp/releases/latest                              the newest version, as text
//   /ptxp/releases/ptxp-v<version>/ptxp-<target>.tar.gz[.sha256]
//   /ptxp/releases/ptxp-v<version>/SHA256SUMS
//
// The files are the GitHub release assets of tag ptxp-v<version>. The
// repository is private, so they are fetched here with a server-side token
// (PTXP_RELEASES_GITHUB_TOKEN, read-only contents) and passed through; the
// token never reaches the client. Assets are immutable per version, so the
// CDN keeps them; `latest` revalidates every 5 minutes.
const REPO = process.env.PTXP_RELEASES_REPO ?? 'kortix-ai/platinum';
const VERSION = /^ptxp-v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const ASSET = /^(?:ptxp-[a-z0-9_]+-[a-z0-9_]+-[a-z0-9_]+(?:-[a-z0-9_]+)?\.tar\.gz(?:\.sha256)?|SHA256SUMS)$/;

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

function text(status: number, body: string, cache = 'no-store'): Response {
  return new Response(body.endsWith('\n') ? body : `${body}\n`, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': cache },
  });
}

type Release = { tag_name: string; prerelease: boolean; draft: boolean; assets: { id: number; name: string; size: number }[] };

async function latest(): Promise<Response> {
  const r = await gh(`/repos/${REPO}/releases?per_page=100`);
  if (!r.ok) return text(503, 'ptxp releases are not reachable right now; try again, or pick one with --version');
  const rows = (await r.json()) as Release[];
  const newest = rows.find((x) => !x.draft && !x.prerelease && VERSION.test(x.tag_name));
  if (!newest) return text(404, 'no ptxp release yet');
  return text(200, newest.tag_name.replace(/^ptxp-v/, ''), 'public, max-age=300, s-maxage=300, stale-while-revalidate=3600');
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
      // A version's files never change.
      'cache-control': 'public, max-age=31536000, immutable',
    },
  });
}

export async function GET(_req: Request, ctx: { params: Promise<{ path: string[] }> }) {
  const { path } = await ctx.params;
  if (path.length === 1 && path[0] === 'latest') return latest();
  if (path.length === 2 && VERSION.test(path[0]) && ASSET.test(path[1])) return asset(path[0], path[1]);
  return text(404, 'not a ptxp release file (see https://platinum.dev/ptxp)');
}
