#!/usr/bin/env bun
// Newer versions of what the app templates run. Prints one line per template; with --write it also puts the newer image
// into the file. It opens nothing and merges nothing (.github/workflows/app-templates-weekly.yml does the first).
// Run: bun apps/api/scripts/bump-app-templates.ts [--write] [id…]
//
// A newer version is a tag written like the one in the file ("v2.51.10", "2026.12.26-34c191342") with higher numbers, so
// never a release candidate, another variant or an architecture. A file that pins a digest follows the tag `latest`.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { appTemplates } from '../src/apps/templates';
import { bearerChallenge, parseImageRef } from '../src/registryProbe';

const INDEX = 'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json';

/** The parts of a tag that count, or null when it is not written like `like`. A part of hex after a hyphen is a commit. */
export function versionLike(tag: string, like: string): number[] | null {
  const shape = like.split(/(-[0-9a-f]{7,}$|\d+)/).map((p) => (/^\d+$/.test(p) ? '(\\d+)' : /^-[0-9a-f]{7,}$/.test(p) ? '-[0-9a-f]{7,}' : p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('');
  const m = new RegExp(`^${shape}$`).exec(tag);
  return m && m.slice(1).map(Number);
}
const isNewer = (a: number[], b: number[]) => { const i = a.findIndex((n, k) => n !== b[k]); return i !== -1 && a[i]! > b[i]!; };
/** The newest of `tags` that is written like `now` and newer than it, or null. */
export function newerTag(now: string, tags: string[]): string | null {
  let best = now;
  for (const t of tags) { const v = versionLike(t, now); if (v && isNewer(v, versionLike(best, now)!)) best = t; }
  return best === now ? null : best;
}

/** Ask a registry as anybody can. */
function registry(host: string) {
  let token: string | null = null;
  return async function ask(path: string, method = 'GET'): Promise<Response> {
    const go = () => fetch(`https://${host}${path}`, { method, headers: { accept: INDEX, ...(token ? { authorization: `Bearer ${token}` } : {}) }, signal: AbortSignal.timeout(30_000) });
    let r = await go();
    const asks = r.status === 401 && !token ? bearerChallenge(r.headers.get('www-authenticate')) : null;
    if (asks) {
      const { realm, ...q } = asks;
      token = ((await (await fetch(`${realm}?${new URLSearchParams(q)}`)).json()) as { token: string }).token;
      r = await go();
    }
    if (!r.ok) throw new Error(`${host}${path.split('?')[0]} answered ${r.status}`);
    return r;
  };
}

/** The image a template would run at its newest, or null when it does already. */
async function newest(image: string): Promise<string | null> {
  const { apiHost, repo, reference } = parseImageRef(image)!, ask = registry(apiHost);
  if (reference.includes(':')) {
    const digest = (await ask(`/v2/${repo}/manifests/latest`, 'HEAD')).headers.get('docker-content-digest');
    if (!digest) throw new Error('the registry names no digest');
    return digest === reference ? null : image.replace(reference, digest);
  }
  const tags: string[] = [];
  for (let path: string | undefined = `/v2/${repo}/tags/list?n=1000`; path;) {
    const r = await ask(path);
    tags.push(...((await r.json()) as { tags: string[] | null }).tags ?? []);
    const next = /<([^>]+)>;\s*rel="?next"?/.exec(r.headers.get('link') ?? '')?.[1];
    path = next && new URL(next, `https://${apiHost}`).href.slice(`https://${apiHost}`.length);
  }
  const tag = newerTag(reference, tags);
  return tag && image.slice(0, -reference.length) + tag;
}

if (import.meta.main) {
  const write = process.argv.includes('--write'), only = process.argv.slice(2).filter((a) => a !== '--write');
  const said = await Promise.all(appTemplates().filter((t) => !only.length || only.includes(t.id)).map(async (t) => {
    try {
      const image = await newest(t.image);
      if (image && write) {
        const file = join(import.meta.dir, '../templates', `${t.id}.toml`);
        writeFileSync(file, readFileSync(file, 'utf8').replace(`image = "${t.image}"`, `image = "${image}"`));
      }
      console.log(image ? `newer  ${t.id}  ${image}` : `same   ${t.id}  ${t.image}`);
      return true;
    } catch (e) { console.log(`FAIL   ${t.id}  ${(e as Error).message}`); return false; }
  }));
  process.exit(said.every(Boolean) ? 0 : 1);
}
