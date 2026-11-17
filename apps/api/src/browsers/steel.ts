// Every fact about the browser server we run, in one place: the upstream Steel
// image (Node API + headless Chromium, unmodified), how it is packaged as a
// template, how its sandbox is sized, and how we tell that Chromium is up.
// A rig finding that changes any of these is a change to this file only.

/** Upstream publishes only `latest`, so the pin is the digest (source read at v0.5.5-beta). */
export const STEEL_IMAGE = 'ghcr.io/steel-dev/steel-browser-api@sha256:9ba1a6d6aa30c658cbeff2b3aa0ff2a2b5a0a423d41465b2d28bb157a6d6767a';

/** The global template, named from the pin so a new digest is a new template. */
export const STEEL_TEMPLATE = `steel-browser-${STEEL_IMAGE.split('@sha256:')[1].slice(0, 8)}`;

/** Steel's HTTP API and CDP WebSocket proxy. The only port ever exposed, and only privately. */
export const STEEL_PORT = 3000;

/** Inside the default org caps. */
export const STEEL_SANDBOX = { cpu: 2, ram_mb: 2048, disk_gb: 10 } as const;

/** The profile lives on the sandbox root disk so a pause keeps it (Steel's default is /tmp). */
export const STEEL_ENV: Record<string, string> = {
  CHROME_USER_DATA_DIR: '/var/lib/platinum-browser/profile',
};

/** Body for POST /v1/templates/from-image (global, admin only).
 *  The entrypoint is spelled out because an explicit one runs from `/`, and
 *  Steel's script resolves its build relative to /app. `--no-nginx` leaves out
 *  the DevTools listener on 9223: nothing here uses it, and Chromium's own
 *  9222 stays on loopback, so port 3000 is the only way in. */
export const STEEL_TEMPLATE_BUILD = {
  global: true,
  name: STEEL_TEMPLATE,
  image: STEEL_IMAGE,
  entrypoint: 'cd /app && exec /app/api/entrypoint.sh --no-nginx',
  default_cpu: STEEL_SANDBOX.cpu,
  default_ram_mb: STEEL_SANDBOX.ram_mb,
  default_disk_gb: STEEL_SANDBOX.disk_gb,
  size_mb: 4096,
} as const;

/** Chromium's own DevTools endpoint, asked from inside the guest. Steel's /v1/health
 *  can answer ok before Chromium is up, so it is not the readiness signal. curl
 *  when the image has it, else a node fetch (the image always has node). */
export const CDP_PROBE_CMD = ['sh', '-c',
  'if command -v curl >/dev/null 2>&1; then curl -fsS --max-time 3 http://127.0.0.1:9222/json/version; '
  + 'else node -e "fetch(\'http://127.0.0.1:9222/json/version\').then(r=>r.ok?r.text():Promise.reject(r.status)).then(t=>console.log(t)).catch(()=>process.exit(1))"; fi'];

/** A probe answered when it exited 0 and printed Chromium's version object. */
export function cdpProbeOk(r: { exit_code?: number; stdout?: string } | null | undefined): boolean {
  return !!r && (r.exit_code ?? 1) === 0 && /"webSocketDebuggerUrl"|"Browser"/.test(r.stdout ?? '');
}

export const CDP_PROBE_EXEC_TIMEOUT_MS = 5_000;
export const CDP_PROBE_INTERVAL_MS = 1_000;
/** Chromium after a cold boot or a resume. */
export const CDP_READY_TIMEOUT_MS = 90_000;
/** The sandbox reaching `running`, counted from the create/resume call (which holds up to 60 s
 *  itself). With CDP_READY_TIMEOUT_MS it keeps a create under Bun's 255 s per-request cap. */
export const SANDBOX_RUNNING_TIMEOUT_MS = 120_000;
