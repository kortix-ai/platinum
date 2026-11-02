// `pt api` — authenticated passthrough to any endpoint (the gh-style escape
// hatch), so the CLI covers 100% of the API even where there's no porcelain.
import { defineCommand } from 'citty';
import { readFileSync } from 'node:fs';
import { GLOBAL_ARGS, handler } from '../util';
import { render } from '../output';

export const apiCommand = defineCommand({
  meta: { name: 'api', description: 'Make an authenticated request to any API endpoint (e.g. `pt api /v1/sandboxes`).' },
  args: {
    ...GLOBAL_ARGS,
    endpoint: { type: 'positional', required: true, description: 'Path (/v1/sandboxes), or a METHOD when a path follows' },
    target: { type: 'positional', required: false, description: 'Path, when the first arg is a METHOD (pt api POST /v1/sandboxes)' },
    method: { type: 'string', alias: 'X', description: 'HTTP method (default GET, or POST when --data is given)' },
    data: { type: 'string', alias: 'd', description: 'JSON body: literal, @file, or - for stdin' },
    query: { type: 'string', description: 'Query string, e.g. "state=running&limit=20"' },
  },
  run: handler(async (ctx, args) => {
    let path = String(args.endpoint).trim();
    let method = args.method as string | undefined;
    if (/^(GET|POST|PUT|PATCH|DELETE|HEAD)$/i.test(path) && args.target) {
      // `pt api POST /v1/x` — method + path as two positionals.
      method = method || path.toUpperCase();
      path = String(args.target);
    } else {
      // `pt api "POST /v1/x"` — method + path quoted as one arg.
      const m = /^(GET|POST|PUT|PATCH|DELETE|HEAD)\s+(.+)$/i.exec(path);
      if (m) { method = method || m[1].toUpperCase(); path = m[2]; }
    }

    let body: string | undefined;
    const raw = args.data as string | undefined;
    if (raw !== undefined) {
      // The client sends strings verbatim. Parsing here would strip JSON string
      // quotes and turn JSON null into an absent body; keep every input raw.
      body = raw === '-' ? readFileSync(0, 'utf8') : raw.startsWith('@') ? readFileSync(raw.slice(1), 'utf8') : raw;
    }
    const query: Record<string, string> = {};
    if (args.query) for (const kv of String(args.query).split('&')) {
      const i = kv.indexOf('='); if (i > 0) query[kv.slice(0, i)] = decodeURIComponent(kv.slice(i + 1));
    }
    method = method || (body !== undefined ? 'POST' : 'GET');
    const res = await ctx.client.request(method, path, { query, body });
    // Arbitrary shapes → JSON by default (a table would truncate); honour -o yaml.
    render(res, ctx.output === 'yaml' ? 'yaml' : 'json');
  }, { resourceIds: false }),
});
