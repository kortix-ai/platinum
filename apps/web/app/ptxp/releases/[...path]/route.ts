// /ptxp/releases/… — the public home of ptxp releases, the installer's
// default base (ptxp/install.sh PTXP_DEFAULT_BASE) and box setup's and
// `ptxp update`'s (ptxp setup.rs RELEASE_BASE). The layout is ptxp/DESIGN.md
// "Releases":
//
//   /ptxp/releases/latest                              the newest version, as text
//   /ptxp/releases/ptxp-v<version>/ptxp-<target>.tar.gz[.sha256]
//   /ptxp/releases/ptxp-v<version>/SHA256SUMS
//
// Where the files come from, first that has them:
//   1. npm: ptxp-release.yml publishes every release's files as the public
//      package @platinum-dev/ptxp-dist@<version>. `latest` is the registry's
//      latest; a file is a redirect to that version's file on the jsDelivr
//      CDN (immutable). No secret anywhere.
//   2. the GitHub release of tag ptxp-v<version>, when this deployment has
//      PTXP_RELEASES_GITHUB_TOKEN (read-only contents; the repository is
//      private): fetched here and passed through, the token never reaching
//      the client. Releases from before npm (0.1.x) live only there.
const REPO = process.env.PTXP_RELEASES_REPO ?? 'kortix-ai/platinum';
const NPM_PACKAGE = process.env.PTXP_RELEASES_NPM ?? '@platinum-dev/ptxp-dist';
const NPM_REGISTRY = (process.env.PTXP_RELEASES_REGISTRY ?? 'https://registry.npmjs.org').replace(/\/$/, '');
const NPM_CDN = (process.env.PTXP_RELEASES_CDN ?? 'https://cdn.jsdelivr.net/npm').replace(/\/$/, '');
const VERSION = /^ptxp-v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const ASSET = /^(?:ptxp-[a-z0-9_]+-[a-z0-9_]+-[a-z0-9_]+(?:-[a-z0-9_]+)?\.tar\.gz(?:\.sha256)?|SHA256SUMS)$/;
const IMMUTABLE = 'public, max-age=31536000, immutable';
const LATEST_CACHE = 'public, max-age=300, s-maxage=300, stale-while-revalidate=3600';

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

/** The registry's document for the package (`/latest`) or one version; null when it has none. */
async function npm(what: string): Promise<{ version?: string } | null> {
  try {
    const r = await fetch(`${NPM_REGISTRY}/${NPM_PACKAGE.replace('/', '%2f')}/${encodeURIComponent(what)}`, {
      headers: { accept: 'application/json', 'user-agent': 'platinum.dev ptxp releases' },
      cache: 'no-store',
    });
    if (!r.ok) return null;
    return (await r.json()) as { version?: string };
  } catch {
    return null;
  }
}

type Release = { tag_name: string; prerelease: boolean; draft: boolean; assets: { id: number; name: string; size: number }[] };

async function latest(): Promise<Response> {
  const fromNpm = (await npm('latest'))?.version;
  if (fromNpm && VERSION.test(`ptxp-v${fromNpm}`)) return text(200, fromNpm, LATEST_CACHE);
  if (!process.env.PTXP_RELEASES_GITHUB_TOKEN) return text(503, 'ptxp releases are not reachable right now; try again, or pick one with --version');
  const r = await gh(`/repos/${REPO}/releases?per_page=100`);
  if (!r.ok) return text(503, 'ptxp releases are not reachable right now; try again, or pick one with --version');
  const rows = (await r.json()) as Release[];
  const newest = rows.find((x) => !x.draft && !x.prerelease && VERSION.test(x.tag_name));
  if (!newest) return text(404, 'no ptxp release yet');
  return text(200, newest.tag_name.replace(/^ptxp-v/, ''), LATEST_CACHE);
}

async function asset(tag: string, name: string): Promise<Response> {
  const version = tag.replace(/^ptxp-v/, '');
  if ((await npm(version))?.version === version) {
    return new Response(null, {
      status: 302,
      headers: { location: `${NPM_CDN}/${NPM_PACKAGE}@${version}/${name}`, 'cache-control': IMMUTABLE },
    });
  }
  if (!process.env.PTXP_RELEASES_GITHUB_TOKEN) return text(404, `no release ${tag}`);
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
      'cache-control': IMMUTABLE,
    },
  });
}

export async function GET(_req: Request, ctx: { params: Promise<{ path: string[] }> }) {
  const { path } = await ctx.params;
  if (path.length === 1 && path[0] === 'latest') return latest();
  if (path.length === 2 && VERSION.test(path[0]) && ASSET.test(path[1])) return asset(path[0], path[1]);
  return text(404, 'not a ptxp release file (see https://platinum.dev/ptxp)');
}
