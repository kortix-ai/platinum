"""The repository picker's API over a GitHub account of thousands. Beside checks_apps.py, whose rules hold here too.

No target has a GitHub account to list, so the check starts one more copy of the running control plane on its own box
(cp_copy.py) and gives it one more answer to fetch: api.github.com, for the made-up token of this check alone. Everything
else that copy does goes where it always goes.
"""
from checks_apps import apps_on
from core import Fail, check
from cp_copy import refuse_production, with_copy

HAS, NEEDLE = 2400, 2351

# Bun loads this before the server. GitHub pages as it does: 100 at most, and a Link header that names the next and the
# last page. Its search answers with a repository the token was never given. An answer the check asks to be cut breaks off.
STANDIN = r"""
import { appendFileSync, readFileSync } from 'node:fs';
const real = globalThis.fetch, rows = Array.from({ length: @HAS@ }, (_, i) => `giga/${i + 1 === @NEEDLE@ ? 'Hidden-Needle' : `r${i + 1}`}`);
const repo = (full_name: string) => ({ full_name, private: true, default_branch: 'main', clone_url: `https://github.com/${full_name}.git` });
globalThis.fetch = Object.assign(async (to: any, init?: any) => {
  const u = new URL(to?.url ?? String(to));
  if (u.hostname !== 'api.github.com' || new Headers(init?.headers).get('authorization') !== 'Bearer ' + process.env.GIGA_GITHUB_TOKEN) return real(to, init);
  const log = process.env.GIGA_GITHUB_LOG!, cut = readFileSync(log, 'utf8').endsWith('cut\n');
  appendFileSync(log, u.pathname + u.search + '\n');
  if (u.pathname === '/user') return Response.json({ login: 'giga' });
  if (u.pathname === '/search/repositories') return Response.json({ total_count: 1, items: [repo('stranger/hidden-needle')] });
  if (u.pathname !== '/user/repos') return Response.json({ message: 'Not Found' }, { status: 404 });
  if (cut) return new Response('[{"full_name":"giga/r', { headers: { 'content-type': 'application/json' } });
  const per = Math.min(100, Number(u.searchParams.get('per_page') ?? 30)), page = Number(u.searchParams.get('page') ?? 1), last = Math.ceil(rows.length / per);
  const at = (n: number, rel: string) => { const l = new URL(u); l.searchParams.set('page', String(n)); return `<${l}>; rel="${rel}"`; };
  return Response.json(rows.slice((page - 1) * per, page * per).map(repo), { headers: page < last ? { link: `${at(page + 1, 'next')}, ${at(last, 'last')}` } : {} });
}, real);
"""

# Against the copy, as a client of its API.
DRIVE = r"""
asked = lambda: len(open(log).read().splitlines())
def walk(at, q=''):
    names, sizes, cursor, n = [], [], None, asked()
    for _ in range(40):
        code, b = call('GET', at + '?' + urllib.parse.urlencode({**({'q': q} if q else {}), **({'cursor': cursor} if cursor else {})}))
        if code != 200: return {'error': [code, word(b)]}
        names += [r['full_name'] for r in b['repos']]; sizes.append(len(b['repos'])); cursor = b.get('next_cursor')
        if not cursor: break
    return {'names': names, 'sizes': sizes, 'ended': not cursor, 'asked': asked() - n}
cid = None
try:
    code, b = call('POST', '/v1/apps/connections', {'token': token, 'name': 'giga repos'})
    if code != 201: end('connect answered %s %s' % (code, word(b)))
    cid, at = b['id'], '/v1/apps/connections/%s/repos' % b['id']
    n, t = asked(), time.time()
    code, b = call('GET', at)
    seen['first'] = {'code': code, 'repos': len(b.get('repos') or []) if isinstance(b, dict) else 0, 'asked': asked() - n, 'ms': round((time.time() - t) * 1000)}
    seen['all'] = walk(at)
    seen['search'] = walk(at, 'hidden-needle')
    seen['bad_cursor'] = call('GET', at + '?cursor=0')[0]
    open(log, 'a').write('cut\n')
    said = lambda code, b: [code, b.get('code'), len(b.get('repos') or [])]
    seen['cut'] = [said(*call('GET', at)), said(*call('GET', at))]
    seen['removed'] = [call('DELETE', '/v1/apps/connections/' + cid)[0], call('GET', at + '?q=hidden-needle')[0]]
    cid = None
finally:
    if cid: call('DELETE', '/v1/apps/connections/' + cid)
"""


@check("apps.repository_picker", "lifecycle", kind="correctness", cost="light", serial=True)
def repository_picker(ctx):
    """A connection to an account of 2400 repositories lists 100 for one GitHub call, reaches every one of them page by page, and a search finds number 2351 and nothing the token was not given. A list whose answer breaks off on the way is an error, not an account without repositories."""
    refuse_production(ctx)
    with apps_on(ctx):
        seen = with_copy(ctx, STANDIN.replace("@HAS@", str(HAS)).replace("@NEEDLE@", str(NEEDLE)), DRIVE)
    first, every, search = seen["first"], seen["all"], seen["search"]
    ctx.metrics.update(repos_first_page=first["repos"], first_page_ms=first["ms"], first_page_github_calls=first["asked"],
                       repos_reached=len(set(every.get("names", []))), search_found=search.get("names", []).count("giga/Hidden-Needle"),
                       search_requests=len(search.get("sizes", [])), search_github_calls=search.get("asked"))
    want = {"giga/Hidden-Needle" if i == NEEDLE else f"giga/r{i}" for i in range(1, HAS + 1)}
    if (first["code"], first["repos"], first["asked"]) != (200, 100, 1):
        raise Fail(f"the first page is not 100 repositories for one GitHub call: {first}")
    if set(every.get("names", [])) != want or len(every["names"]) != HAS or max(every["sizes"]) > 100 or not every["ended"]:
        raise Fail(f"the pages reach {ctx.metrics['repos_reached']} of {HAS} repositories: {every.get('error') or every['sizes'][:30]}")
    if search.get("names") != ["giga/Hidden-Needle"] or not search["ended"]:
        raise Fail(f"a search for number {NEEDLE} found {search.get('names', [])[:5]}: {search.get('error')}")
    if len(search["sizes"]) > 3 or search["asked"] > HAS // 100:
        raise Fail(f"the search took {len(search['sizes'])} requests and {search['asked']} GitHub calls")
    ctx.metrics["empty_lists_shown"] = sum(code == 200 and not n for code, _, n in seen["cut"])
    if seen["cut"] != [[502, "github_error", 0], [200, None, 100]]:
        raise Fail(f"a list that broke off on the way, and the next one, answered (status, code, repositories) {seen['cut']}")
    if seen["bad_cursor"] != 400 or seen["removed"][0] != 200 or seen["removed"][1] != 404:
        raise Fail(f"a bad cursor answered {seen['bad_cursor']}, a removal and a search of what was removed {seen['removed']}")
