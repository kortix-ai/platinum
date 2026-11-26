// Dev tools fake data for the Apps page (AppsTab.tsx). LOCAL ONLY: devtools.tsx routes every GET under /v1/apps
// here when the Apps source is in Mock mode. Bodies follow apps/api/src/api/apps.ts (appView: the drizzle row in
// camelCase, plus `url` and a masked `runtime_env`) and the fields AppsTab.tsx reads. Everything is a pure function of
// the row index, so the 4s poll on a deploying app never reshuffles the table.

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const pick = <T,>(xs: T[], i: number) => xs[i % xs.length];
const DOMAIN = 'apps.platinum.dev';
const DAY = 60 * 24;

type Source =
  | { kind: 'image'; image: string }
  | { kind: 'git'; repo: string; ref?: string; subdir?: string; dockerfile?: string; connection_id?: string; has_token: boolean }
  | { kind: 'source'; context_s3_key: string; dockerfile?: string };
type Release = { status: 'live' | 'building' | 'booting' | 'superseded' | 'failed'; min: number; ref?: string; image?: string; error?: string };
type Env = Record<string, { secret: true } | { secret: false; value: string }>;
type Spec = {
  slug: string; name: string | null; state: string; source: Source; port: number; healthPath: string;
  cpu: number; ramMb: number; diskGb: number; region: string; createdMin: number; updatedMin: number;
  buildEnv: Record<string, string>; env: Env; releases: Release[];   // releases newest first
};

const plain = (value: string) => ({ secret: false as const, value });
const sealed = { secret: true as const };
const git = (repo: string, ref: string, subdir?: string): Source =>
  ({ kind: 'git', repo: `https://github.com/acme/${repo}.git`, ref, ...(subdir ? { subdir } : {}), connection_id: 'gc_dev1', has_token: false });

const SPECS: Spec[] = [
  {
    slug: 'docs-site', name: 'Docs', state: 'running', source: git('docs', 'main', 'apps/docs'), port: 3000, healthPath: '/',
    cpu: 1, ramMb: 1024, diskGb: 5, region: 'eu-west', createdMin: 24 * DAY, updatedMin: 95,
    buildEnv: { NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1' },
    env: { NEXT_PUBLIC_SITE_URL: plain('https://docs.acme.dev'), ALGOLIA_APP_ID: plain('KX3D9QZ1'), ALGOLIA_ADMIN_KEY: sealed },
    releases: [
      { status: 'live', min: 95 }, { status: 'failed', min: 140, error: 'build failed: next build exited 1 (Type error in app/guides/page.tsx)' },
      { status: 'superseded', min: 3 * DAY }, { status: 'superseded', min: 9 * DAY }, { status: 'superseded', min: 24 * DAY },
    ],
  },
  {
    slug: 'api-gateway', name: 'Public API gateway', state: 'running', source: { kind: 'image', image: 'ghcr.io/acme/api-gateway:2.14.1' },
    port: 8080, healthPath: '/healthz', cpu: 2, ramMb: 2048, diskGb: 10, region: 'us-east', createdMin: 31 * DAY, updatedMin: 6 * 60,
    buildEnv: {},
    env: { UPSTREAM_URL: plain('http://10.0.4.12:9000'), RATE_LIMIT_RPS: plain('500'), LOG_LEVEL: plain('info'), JWT_SIGNING_KEY: sealed, DATABASE_URL: sealed },
    releases: [
      { status: 'live', min: 6 * 60, image: 'ghcr.io/acme/api-gateway:2.14.1' },
      { status: 'superseded', min: 4 * DAY, image: 'ghcr.io/acme/api-gateway:2.14.0' },
      { status: 'superseded', min: 12 * DAY, image: 'ghcr.io/acme/api-gateway:2.13.2' },
      { status: 'superseded', min: 31 * DAY, image: 'ghcr.io/acme/api-gateway:2.13.0' },
    ],
  },
  {
    slug: 'preview-pr-142', name: 'web · PR #142', state: 'deploying', source: git('web', 'feat/billing-v2'), port: 3000, healthPath: '/api/health',
    cpu: 1, ramMb: 2048, diskGb: 5, region: 'eu-west', createdMin: 2 * DAY, updatedMin: 2,
    buildEnv: { NODE_ENV: 'production', NEXT_PUBLIC_API_URL: 'https://api-dev.acme.dev' },
    env: { NEXT_PUBLIC_API_URL: plain('https://api-dev.acme.dev'), STRIPE_SECRET_KEY: sealed, SESSION_SECRET: sealed },
    releases: [{ status: 'building', min: 2 }, { status: 'live', min: 5 * 60 }, { status: 'superseded', min: 2 * DAY }],
  },
  {
    slug: 'admin', name: 'Back office', state: 'degraded', source: git('admin', 'main'), port: 4000, healthPath: '/health',
    cpu: 1, ramMb: 1024, diskGb: 5, region: 'us-east', createdMin: 18 * DAY, updatedMin: 50,
    buildEnv: { NODE_ENV: 'production' },
    env: { DATABASE_URL: sealed, ADMIN_EMAILS: plain('ops@acme.dev,ada@acme.dev'), SENTRY_DSN: sealed },
    releases: [{ status: 'live', min: 2 * DAY }, { status: 'superseded', min: 7 * DAY }, { status: 'superseded', min: 18 * DAY }],
  },
  {
    slug: 'status-page', name: 'Status', state: 'stopped', source: { kind: 'image', image: 'louislam/uptime-kuma:1.23.16' },
    port: 3001, healthPath: '/', cpu: 1, ramMb: 512, diskGb: 2, region: 'eu-west', createdMin: 40 * DAY, updatedMin: 3 * DAY,
    buildEnv: {}, env: { TZ: plain('UTC') },
    releases: [{ status: 'live', min: 21 * DAY, image: 'louislam/uptime-kuma:1.23.16' }, { status: 'superseded', min: 40 * DAY, image: 'louislam/uptime-kuma:1.23.11' }],
  },
  {
    slug: 'webhook-relay', name: null, state: 'failed', source: git('relay', 'main'), port: 8000, healthPath: '/ready',
    cpu: 1, ramMb: 512, diskGb: 2, region: 'us-east', createdMin: 3 * 60, updatedMin: 2 * 60 + 40,
    buildEnv: { PYTHON_VERSION: '3.12' }, env: { RELAY_TARGET: plain('https://hooks.acme.dev/in'), RELAY_SIGNING_SECRET: sealed },
    releases: [
      { status: 'failed', min: 2 * 60 + 40, error: 'health check failed: GET :8000/ready did not answer 2xx within 120s' },
      { status: 'failed', min: 3 * 60, error: 'build failed: pip install exited 1 (no matching distribution for uvloop==0.21.9)' },
    ],
  },
];

const appId = (i: number) => `app_dev${String(i + 1).padStart(4, '0')}`;
const dplId = (i: number, seq: number) => `dpl_dev${i + 1}_${String(seq).padStart(3, '0')}`;
const SHAS = ['3f9c2a1', 'b71e04d', '9ad3c58', 'e02f6b7', '5c48d1e', 'a6b90f3', '1d7e2c4'];

function relSource(s: Spec, r: Release): Source {
  if (s.source.kind === 'image') return r.image ? { kind: 'image', image: r.image } : s.source;
  if (s.source.kind === 'git') return { ...s.source, ref: r.ref || s.source.ref };
  return s.source;
}

function deployments(s: Spec, i: number) {
  const n = s.releases.length;
  return s.releases.map((r, k) => {
    const seq = n - k;
    const built = r.status !== 'building' && !(r.status === 'failed' && /^build failed/.test(r.error || ''));
    return {
      id: dplId(i, seq), appId: appId(i), orgId: 'org_dev', seq, source: relSource(s, r),
      templateId: built ? `tpl_app_dev${i + 1}_${seq}` : null,
      sandboxId: r.status === 'live' || r.status === 'superseded' ? `sbx_app_dev${i + 1}_${seq}` : null,
      env_snapshot: s.env, status: r.status, errorMessage: r.error ?? null,
      createdAt: ago(r.min), createdBy: 'usr_dev',
    };
  });
}

function appRow(i: number) {
  const s = SPECS[i];
  const dpls = deployments(s, i);
  const current = dpls.find(d => d.status === 'live');
  return {
    id: appId(i), orgId: 'org_dev', slug: s.slug, name: s.name, source: s.source,
    buildEnv: s.buildEnv, port: s.port, healthPath: s.healthPath, cpu: s.cpu, ramMb: s.ramMb, diskGb: s.diskGb, region: s.region,
    currentDeploymentId: current?.id ?? null, currentSandboxId: current?.sandboxId ?? null,
    state: s.state, createdAt: ago(s.createdMin), createdBy: 'usr_dev', updatedAt: ago(s.updatedMin), deletedAt: null,
    url: `https://${s.slug}.${DOMAIN}/`, runtime_env: s.env,
  };
}

function detail(i: number) {
  const s = SPECS[i];
  const hook = s.source.kind === 'git'
    ? { path: `/v1/apps/${appId(i)}/git-push`, secret: pick(['8e1f0c3a9b7d4e2f6a5c1b0d9e8f7a6b', '2c4e6a8b0d1f3e5a7c9b1d3f5e7a9c0b'], i), content_type: 'application/json', events: ['push'] }
    : undefined;
  return { ...appRow(i), deployments: deployments(s, i), git_webhook: hook };
}

/* ── build + runtime logs ─────────────────────────────────────────────────── */

// Clock for log lines, rounded to the minute so a live-tail poll shows the same text until a minute passes.
const stamp = (minAgo: number, sec = 0) => {
  const base = Math.floor(Date.now() / 60_000) * 60_000;
  return new Date(base - minAgo * 60_000 + sec * 1000).toISOString().replace('T', ' ').slice(0, 19);
};

function buildLog(s: Spec, i: number, d: ReturnType<typeof deployments>[number]): string {
  const src = d.source;
  const sha = pick(SHAS, i + d.seq);
  const head: string[] = [];
  if (src.kind === 'image') {
    head.push(`==> pulling ${src.image}`, 'Trying to pull ' + src.image + '...', 'Getting image source signatures',
      'Copying blob sha256:7a3e…c1f0 done', 'Copying blob sha256:41d9…88ab done', 'Copying config sha256:e5b2…09d4 done',
      'Writing manifest to image destination');
  } else if (src.kind === 'git') {
    head.push(`==> cloning ${src.repo} @ ${src.ref || 'main'}`, `Cloning into '/build/src'...`, `HEAD is now at ${sha} ${pick(['fix: guard empty search index', 'feat: billing usage table', 'chore: bump deps', 'refactor: split auth middleware'], i + d.seq)}`);
    if (src.subdir) head.push(`==> using subdirectory ${src.subdir}`);
    if (s.port === 3000) {
      head.push('==> no Dockerfile found, detecting framework (nixpacks)', '  ╔══════ Nixpacks v1.29.1 ══════╗', '  ║ setup  │ nodejs_22, pnpm-9 ║', '  ║ install│ pnpm i --frozen-lockfile ║', '  ║ build  │ pnpm run build ║', '  ║ start  │ pnpm run start ║', '  ╚══════════════════════════════╝',
        'Packages: +812', 'Progress: resolved 812, reused 790, downloaded 22, added 812, done', '> next build', '   ▲ Next.js 16.0.3', '   Creating an optimized production build ...');
    } else if (s.buildEnv.PYTHON_VERSION) {
      head.push('==> Dockerfile found at Dockerfile', 'STEP 1/6: FROM python:3.12-slim', 'STEP 2/6: WORKDIR /app', 'STEP 3/6: COPY requirements.txt .', 'STEP 4/6: RUN pip install -r requirements.txt',
        'Collecting fastapi==0.115.6', 'Collecting uvicorn[standard]==0.34.0');
    } else {
      head.push('==> Dockerfile found at Dockerfile', 'STEP 1/7: FROM node:22-alpine AS deps', 'STEP 2/7: RUN npm ci --omit=dev', 'added 418 packages in 21s', 'STEP 3/7: COPY . .', 'STEP 4/7: RUN npm run build');
    }
  } else {
    head.push(`==> unpacking build context ${src.context_s3_key}`);
  }
  if (d.status === 'building') return [...head, '…'].join('\n');
  if (d.status === 'failed' && d.errorMessage?.startsWith('build failed')) {
    const tail = s.buildEnv.PYTHON_VERSION
      ? ['ERROR: Could not find a version that satisfies the requirement uvloop==0.21.9 (from versions: 0.19.0, 0.20.0, 0.21.0)', 'ERROR: No matching distribution found for uvloop==0.21.9', 'Error: building at STEP "RUN pip install -r requirements.txt": exit status 1']
      : ['Failed to compile.', '', './app/guides/page.tsx:41:17', "Type error: Property 'slug' does not exist on type 'Guide | undefined'.", '', 'Next.js build worker exited with code: 1', 'ELIFECYCLE  Command failed with exit code 1.'];
    return [...head, ...tail, `==> ${d.errorMessage}`].join('\n');
  }
  return [...head,
    ...(s.port === 3000 ? ['   ✓ Compiled successfully in 38.2s', '   ✓ Generating static pages (64/64)', '   Route (app)                Size  First Load JS', '   ┌ ○ /                    5.1 kB        118 kB', '   └ ○ /guides/[slug]       2.4 kB        115 kB'] : []),
    '==> exporting rootfs', `rootfs: ${pick([412, 286, 538, 197], i)} MB, ${pick([18_204, 9_871, 22_416, 6_032], i)} files`,
    `==> template tpl_app_dev${i + 1}_${d.seq} ready in ${pick([71, 44, 96, 58], i + d.seq)}s`,
  ].join('\n');
}

function runtimeLog(s: Spec, i: number): string {
  const lines: string[] = [];
  const boot = 50;
  lines.push(`[${stamp(boot)}] pt-init: mounting rootfs, applying /etc/pt-env (${Object.keys(s.env).length} vars)`,
    `[${stamp(boot, 1)}] pt-init: starting app on :${s.port}`);
  const paths = s.slug === 'docs-site' ? ['/', '/guides/quickstart', '/guides/sandboxes', '/api/search?q=volumes', '/_next/static/chunks/main.js', '/reference/cli']
    : s.slug === 'api-gateway' ? ['/v1/orders', '/v1/orders/ord_9f2', '/v1/customers', '/healthz', '/v1/webhooks/stripe', '/v1/products?limit=50']
      : ['/', '/users', '/users/usr_31', '/health', '/reports/daily', '/api/flags'];
  if (s.slug === 'api-gateway') lines.push(`[${stamp(boot, 2)}] INFO gateway v2.14.1 listening addr=0.0.0.0:8080 upstream=${(s.env.UPSTREAM_URL as { value: string }).value}`);
  else if (s.slug === 'admin') lines.push(`[${stamp(boot, 2)}] server listening on http://0.0.0.0:4000`);
  else lines.push(`[${stamp(boot, 2)}]    ▲ Next.js 16.0.3`, `[${stamp(boot, 2)}]    - Local: http://0.0.0.0:${s.port}`, `[${stamp(boot, 3)}]  ✓ Ready in 412ms`);
  for (let k = 0; k < 44; k++) {
    const minAgo = boot - 1 - k;
    const path = pick(paths, k * 7 + i);
    let status = pick([200, 200, 200, 304, 200, 200, 201, 200], k + i);
    let ms = 4 + ((k * 37 + i * 11) % 90);
    if (s.state === 'degraded' && k % 5 === 3) { status = 503; ms = 30_000; }
    if (s.slug === 'api-gateway') lines.push(`[${stamp(minAgo, k % 60)}] INFO req method=${pick(['GET', 'GET', 'POST', 'GET'], k)} path=${path} status=${status} dur=${ms}ms`);
    else lines.push(`[${stamp(minAgo, k % 60)}] ${pick(['GET', 'GET', 'GET', 'POST'], k)} ${path} ${status} ${ms}ms`);
    if (s.state === 'degraded' && k % 5 === 3) lines.push(`[${stamp(minAgo, (k % 60) + 1)}] error: pg pool exhausted (max 10 clients), request timed out after 30000ms`);
  }
  return lines.join('\n');
}

/* ── git connections ─────────────────────────────────────────────────────── */

const CONNECTIONS = [
  { id: 'gc_dev1', provider: 'github', kind: 'github_app_installation', name: 'acme · GitHub', account_login: 'acme', installation_id: 51_204_118, created_at: ago(45 * DAY) },
  { id: 'gc_dev2', provider: 'github', kind: 'pat', name: 'ada-lovelace', account_login: 'ada-lovelace', installation_id: null, created_at: ago(12 * DAY) },
];
const REPOS: Record<string, Array<{ full_name: string; private: boolean; default_branch: string; clone_url: string }>> = {
  gc_dev1: ['docs', 'web', 'admin', 'relay', 'api-gateway', 'marketing-site', 'infra'].map((r, k) =>
    ({ full_name: `acme/${r}`, private: k !== 0 && k !== 5, default_branch: r === 'infra' ? 'trunk' : 'main', clone_url: `https://github.com/acme/${r}.git` })),
  gc_dev2: ['dotfiles', 'notebook-server', 'side-project'].map((r) =>
    ({ full_name: `ada-lovelace/${r}`, private: r !== 'dotfiles', default_branch: 'main', clone_url: `https://github.com/ada-lovelace/${r}.git` })),
};

/* ── router ──────────────────────────────────────────────────────────────── */

export function mockApps(path: string, url: URL, live: any, count: number): any | undefined {
  void url; void live;
  const n = Math.max(1, Math.min(count, SPECS.length));
  const idx = (id: string) => { const i = Array.from({ length: n }, (_, k) => appId(k)).indexOf(id); return i < 0 ? null : i; };
  const p = path.replace(/\/+$/, '');

  if (p === '/v1/apps') return Array.from({ length: n }, (_, i) => appRow(i));
  if (p === '/v1/apps/connections') {
    return { connections: CONNECTIONS, github_app: { configured: true, slug: 'platinum-dev', install_path: '/v1/apps/github/install' } };
  }
  const repos = p.match(/^\/v1\/apps\/connections\/([^/]+)\/repos$/);
  if (repos) return { repos: REPOS[repos[1]] ?? [] };

  const m = p.match(/^\/v1\/apps\/([^/]+)(?:\/(deployments|logs)(?:\/([^/]+))?)?$/);
  if (!m) return undefined;
  const i = idx(m[1]);
  if (i == null) return undefined;
  const s = SPECS[i];
  if (!m[2]) return detail(i);
  if (m[2] === 'logs') return { logs: s.state === 'stopped' || s.state === 'failed' ? '' : runtimeLog(s, i), exit_code: 0 };
  const dpls = deployments(s, i);
  if (!m[3]) return dpls;
  const d = dpls.find(x => x.id === m[3]);
  return d ? { ...d, build_logs: buildLog(s, i, d) } : undefined;
}
