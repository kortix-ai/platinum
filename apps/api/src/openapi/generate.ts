// Auto-generate the OpenAPI 3.1 spec from Hono's live route table (app.routes).
// Paths, methods, params and auth are 100% live-derived and can never drift.
// The ONLY hand-authored layer is SUMMARIES — cosmetic display names keyed by
// "METHOD path". A key that stops matching a live route is simply unused (the
// operation falls back to its generic "METHOD /path" summary), so drift there
// degrades gracefully instead of lying. Written once at boot (server.ts) to
// apps/api/openapi.json and served at GET /openapi.json. NOT computed per request.
//
// Scope: paths/methods/path-params/auth are live-derived. Request/response body
// schemas and query params come from ./registry (keyed "METHOD path", same
// graceful-degradation contract as SUMMARIES) — a static overlay, so this stays
// DB-free and needs no @hono/zod-openapi route migration.
import type { Hono } from 'hono';
import {
  COMPONENTS,
  REQUEST_BODIES,
  REQUEST_MEDIA_TYPES,
  apiKeyOf,
  documentedResponses,
  QUERY_PARAMS,
  HEADER_PARAMS,
  WILDCARD_OPERATIONS,
} from './registry';
import { DEPRECATED_VOLUME_OPERATIONS } from '../vol/publicApi';

const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

const INFO = {
  title: 'Platinum API',
  version: '0.1.0',
  description: 'Sandbox cloud for AI agents — Cloud Hypervisor microVMs on bare metal. E2B-SDK drop-in compatible.',
};
const SERVERS = [
  { url: process.env.PT_API_URL || 'https://api.platinum.dev', description: 'Production' },
  { url: 'http://127.0.0.1:3000', description: 'Local' },
];

type LiveOp = { method: string; path: string; params: string[] };

// Hono ':id' -> '{id}' (incl. a regex constraint `:name{re}` -> {name}); '*' -> '{path}'.
function toOpenApiPath(honoPath: string): { path: string; params: string[] } {
  const params: string[] = [];
  const path = honoPath.split('/').map((seg) => {
    if (seg.startsWith(':')) { const name = seg.slice(1).split('{')[0].replace(/[?*]/g, ''); params.push(name); return `{${name}}`; }
    if (seg === '*') { params.push('path'); return '{path}'; }
    return seg;
  }).join('/');
  return { path: path || '/', params };
}

// Static assets / docs / well-known are served by the same Hono app but aren't API
// operations — keep them out of the client-facing spec.
function isApiRoute(path: string): boolean {
  if (/\.(sh|png|jpe?g|ico|txt|md|css|js|map|woff2?|svg)$/i.test(path)) return false;
  if (/^\/(docs|\.well-known|_admin|dashboard|assets|static|public)(\/|$)/.test(path)) return false;
  return true;
}

function tagFor(path: string): string {
  if (path.startsWith('/internal')) return 'internal';
  // Guest file ops are a product surface of their own (the docs pair them with
  // the exec-files guide) — carve them out of the 40+-operation sandboxes tag.
  if (/^\/v1\/sandboxes\/\{id\}\/files(\/|$)/.test(path)) return 'files';
  const m = path.match(/^\/v1\/([a-zA-Z0-9_-]+)/);
  return m ? m[1] : 'ops';
}

// Display-name overlay, keyed "METHOD path" (OpenAPI-style path). Cosmetic
// only: an entry whose route disappears silently falls back to the generic
// "METHOD /path" summary, so this can go stale but never wrong. Only routes
// whose behavior has been verified end-to-end get an entry.
const SUMMARIES: Record<string, string> = {
  'POST /v1/inference/chat/completions': 'Create a chat completion (OpenAI-compatible)',
  'GET /v1/inference/models':             'List models, with prices and capabilities',
  'GET /v1/inference/usage':              'Inference usage: tokens, requests and cost',
  'GET /v1/billing/events':               'Every charge, oldest first, on a resumable cursor (sandboxes and stored resources)',
  'POST /v1/browsers/{id}/captcha/solve':  'Solve the CAPTCHAs open in a browser now (billed per success)',
  'GET /v1/browsers/{id}/captcha':         'A browser\'s CAPTCHA solves, passes and spend',
  'POST /v1/browser-captcha/solves':       'A browser\'s own agent asks for a solve (per-browser token, not an API key)',
  'GET /v1/browser-captcha/solves/{id}':   'A browser\'s own agent follows a solve (per-browser token)',
  'POST /v1/browser-captcha/events':       'A browser\'s own agent reports what it met (per-browser token)',
  'POST /v1/browser-captcha/exit':         'A browser\'s own agent asks for another exit when a site keeps rejecting it (per-browser token)',
  'GET /v1/browsers/{id}/recordings':        'List a browser\'s session recordings',
  'GET /v1/browsers/{id}/recordings/{rid}':  'Get a session recording, with a URL to its MP4',
  'DELETE /v1/browsers/{id}/recordings/{rid}': 'Delete a session recording',
  'GET /v1/billing/volume-usage':         'Stored-resource usage: volumes, scratch disks, Worker storage, mount image pins',
  'POST /v1/sandboxes/{id}/exec':          'Run a command (argv, no shell)',
  'GET /v1/sandboxes/{id}/network/blocked': 'List the egress the network policy denied (in-memory, per sandbox)',
  'POST /v1/sandboxes/{id}/run-code':      'Run a code snippet (python | bash | node | sh)',
  'POST /v1/sandboxes/{id}/processes':                  'Start a managed process (outlives the request)',
  'GET /v1/sandboxes/{id}/processes':                   'List managed processes (incl. recently exited)',
  'GET /v1/sandboxes/{id}/processes/{handle}':          'Get one managed process (?wait_ms= to block until exit)',
  'GET /v1/sandboxes/{id}/processes/{handle}/logs':     'Read process output by absolute offset',
  'POST /v1/sandboxes/{id}/processes/{handle}/stdin':   'Write to a process’s stdin (or close it)',
  'POST /v1/sandboxes/{id}/processes/{handle}/signal':  'Signal a process (group by default)',
  'POST /v1/sandboxes/{id}/processes/{handle}/resize':  'Resize a PTY process’s window',
  'DELETE /v1/sandboxes/{id}/processes/{handle}':       'Kill a process (record retained)',
  'GET /v1/sandboxes/{id}/processes/{handle}/stream':   'Stream process output (SSE)',
  'GET /v1/sandboxes/{id}/events':         'What happened to a sandbox (failed starts, retries, disk pressure), newest first',
  'GET /v1/sandboxes/{id}/terminal':       'Interactive terminal (WebSocket PTY)',
  'GET /v1/sandboxes/{id}/files':          'Download a file (raw bytes)',
  'GET /v1/browsers/{id}/downloads':             'List what the browser\'s pages downloaded',
  'GET /v1/browsers/{id}/downloads/{name}':      'Read one download, whole (raw bytes)',
  'DELETE /v1/browsers/{id}/downloads/{name}':   'Delete one download',
  'GET /v1/browsers/{id}/uploads':               'List the files put into the browser for upload',
  'POST /v1/browsers/{id}/uploads':              'Put a file into the browser, for a page to upload',
  'DELETE /v1/browsers/{id}/uploads/{name}':     'Delete one upload',
  'PUT /v1/sandboxes/{id}/files':          'Upload a file (raw body, ?path= & ?mode=)',
  'DELETE /v1/sandboxes/{id}/files':       'Delete a file or directory (?recurse=true)',
  'GET /v1/sandboxes/{id}/files/stat':     'Stat a path (size, mode, mtime)',
  'GET /v1/sandboxes/{id}/files/list':     'List a directory',
  'POST /v1/sandboxes/{id}/files/mkdir':   'Create a directory (recursive, ?path= & ?mode=)',
  'GET /v1/sandboxes/{id}/files/find':     'Find files by name glob',
  'GET /v1/sandboxes/{id}/files/grep':     'Search file contents (recursive grep)',
  'POST /v1/sandboxes/{id}/files/replace': 'Find-and-replace across files (sed -E)',
  'GET /v1/sandboxes/{id}/files/watch':    'Watch a directory for changes (SSE)',
  'GET /v1/audit':                         'Org audit log (owner/admin; filters + pagination)',
  'GET /v1/referrals':                     'Your referral code, links, terms, stats, referred accounts and payouts (session only)',
  'POST /v1/referrals/payouts':            'Request a payout of your whole available referral balance (PayPal, bank or credits)',
  'POST /v1/referrals/hit':                'Count one landing on a referral link (public)',

  // Platform
  'GET /v1/me':                            'Current caller identity, organization and scopes',
  'GET /v1/regions':                       'List available regions and capabilities',

  // Billing (public API surface)
  'GET /v1/billing/usage':                 'Current-period compute usage and spend breakdown',
  'GET /v1/billing/limits':                'Get organization monthly spend limit and alert threshold',
  'PUT /v1/billing/limits':                'Set or clear organization monthly spend limit and alert threshold',
  'GET /v1/billing/user-limits':           'List per-member monthly spend caps',
  'PUT /v1/billing/user-limits/{userId}':  'Set or clear a member\'s monthly spend cap',
  'POST /v1/billing/auto-topup':           'Configure automatic credit top-up (threshold and target balance)',

  // Sandboxes
  'GET /v1/sandboxes':                     'List sandboxes (filterable by state, template, metadata)',
  'POST /v1/sandboxes':                    'Create a sandbox microVM',
  'GET /v1/sandboxes/{id}':                'Get sandbox state, resources, ports and metadata',
  'PATCH /v1/sandboxes/{id}':              'Update sandbox metadata or idle timeout',
  'DELETE /v1/sandboxes/{id}':             'Delete a sandbox permanently',
  'POST /v1/sandboxes/{id}/start':         'Start a stopped sandbox',
  'POST /v1/sandboxes/{id}/stop':          'Stop a running sandbox (disk preserved)',
  'POST /v1/sandboxes/{id}/pause':         'Pause a sandbox (memory and disk preserved)',
  'POST /v1/sandboxes/{id}/resume':        'Resume a paused sandbox',
  'POST /v1/sandboxes/{id}/restart':       'Restart a sandbox',
  'POST /v1/sandboxes/{id}/recreate':      'Recreate a sandbox from its template',
  'POST /v1/sandboxes/{id}/resize':        'Resize a sandbox\'s CPU, RAM or disk',
  'POST /v1/sandboxes/{id}/archive':       'Archive a stopped sandbox to cold storage',
  'POST /v1/sandboxes/{id}/backup':        'Create a durable backup of a sandbox',
  'POST /v1/sandboxes/{id}/restore-from-backup': 'Restore a sandbox from a durable backup',
  'POST /v1/sandboxes/{id}/clone':         'Clone a sandbox into a new sandbox',
  'POST /v1/sandboxes/{id}/fork':          'Fork a running sandbox (copy-on-write memory and disk)',
  'GET /v1/sandboxes/{id}/children':       'List sandboxes forked or cloned from this sandbox',
  'POST /v1/sandboxes/{id}/snapshot':      'Take a memory+disk snapshot of a sandbox',
  'GET /v1/sandboxes/{id}/snapshots':      'List snapshots of a sandbox',
  'POST /v1/sandboxes/{id}/restore':       'Restore a sandbox to a snapshot',
  'DELETE /v1/sandboxes/{id}/snapshots/{snapId}': 'Delete a sandbox snapshot',
  'POST /v1/sandboxes/from-snapshot':      'Create a new sandbox from an existing snapshot',
  'GET /v1/sandboxes/snapshots/{snapId}':  'Get snapshot metadata by ID',
  'DELETE /v1/sandboxes/snapshots/{snapId}': 'Delete a snapshot by ID',
  'POST /v1/sandboxes/sweep-failed':       'Delete sandboxes stuck in failed state',
  'GET /v1/sandboxes/{id}/logs':           'Read sandbox serial/boot logs',
  'GET /v1/sandboxes/{id}/metrics':        'Get sandbox CPU, memory and disk metrics',
  'POST /v1/apps':                         'Make an app, and deploy it if it is given a source',
  'GET /v1/apps':                          'List the organization\'s apps',
  'PATCH /v1/apps/{id}':                   'Change an app, and deploy it if that needs a release',
  'DELETE /v1/apps/{id}':                  'Delete an app',
  'GET /v1/apps/deployments':              'List the newest releases of all the organization\'s apps',
  'GET /v1/apps/{id}/deployments':         'List an app\'s releases',
  'GET /v1/apps/{id}/deployments/{d}':     'Get one release of an app, with its log',
  'GET /v1/apps/{id}/deployments/{d}/logs': 'Read on in the log of a release',
  'POST /v1/apps/{id}/deployments/{d}/cancel': 'Cancel a release that does not serve yet',
  'POST /v1/apps/{id}/deploy':             'Deploy an app',
  'POST /v1/apps/{id}/rollback':           'Bring an earlier release of an app back',
  'POST /v1/apps/{id}/stop':               'Stop an app',
  'POST /v1/apps/{id}/start':              'Start an app that is stopped',
  'POST /v1/apps/{id}/restart':            'Restart an app from its disk',
  'POST /v1/apps/{id}/domains':            'Add a hostname of yours to an app',
  'GET /v1/apps/{id}/domains':             'List an app\'s own hostnames, with the DNS records each needs',
  'POST /v1/apps/{id}/domains/{did}/verify': 'Look at the DNS of a hostname now, and let it serve if that is right',
  'PATCH /v1/apps/{id}/domains/{did}':     'Send the visitors of a hostname to another one of the app, or stop that',
  'DELETE /v1/apps/{id}/domains/{did}':    'Take a hostname from an app',
  'POST /v1/apps/connections':             'Connect GitHub with an access token',
  'GET /v1/apps/connections':              'List the organization\'s connections to GitHub',
  'DELETE /v1/apps/connections/{cid}':     'Remove a connection to GitHub',
  'GET /v1/apps/connections/{cid}/repos':  'List or search the repositories that a connection can read',
  'GET /v1/apps/github/install':           'Where to install the GitHub App',
  'POST /v1/apps/static/presign':          'Get an address to upload a static site to',
  'GET /v1/apps/templates':                'List the programs that are ready to run as an app',
  'POST /v1/apps/templates/{id}/deploy':   'Make an app from a template, and deploy it',
  'POST /v1/apps/projects':               'Create a project, to group apps in',
  'GET /v1/apps/projects':                'List the organization\'s projects',
  'GET /v1/apps/projects/{id}':           'Get a project',
  'PATCH /v1/apps/projects/{id}':         'Rename a project',
  'DELETE /v1/apps/projects/{id}':        'Delete a project; no app is deleted with it',
  'GET /v1/apps/log-targets':              'List the places the organization\'s app logs are sent to, and how each does',
  'POST /v1/apps/log-targets':             'Send the logs of all apps, or of one, to an address of your own',
  'PATCH /v1/apps/log-targets/{id}':       'Change a log target\'s address or headers, or start one again that was switched off',
  'DELETE /v1/apps/log-targets/{id}':      'Stop sending logs to a target, and drop what waits for it',
  'POST /v1/apps/log-targets/{id}/test':   'Send one test line to a log target now',
  'GET /v1/apps/{id}/alerts':              'Get an app\'s alerts, how each stands, and the last that fired',
  'PUT /v1/apps/{id}/alerts/{kind}':       'Change one alert of an app',
  'DELETE /v1/apps/{id}/alerts/{kind}':    'Set one alert of an app back to its default',
  'GET /v1/apps/{id}':                     'Get an app, its latest releases and what its GitHub connection allows',
  'POST /v1/apps/{id}/deploy-hook':       'Make an app\'s deploy hook, or replace it',
  'DELETE /v1/apps/{id}/deploy-hook':     'Remove an app\'s deploy hook',
  'POST /v1/apps/{id}/deploy-hook/run':   'Deploy an app by its deploy hook (public)',
  'POST /v1/apps/{id}/git-push':          'Tell an app of a push to its repository (public, signed)',
  'GET /v1/apps/{id}/previews':            'List an app\'s pull request previews, with what one costs and how many there can be',
  'POST /v1/apps/{id}/previews/{number}/deploy': 'Deploy a pull request\'s newest commit as a preview, whatever became of it before',
  'POST /v1/apps/{id}/exec':               'Run a command in one of an app\'s VMs',
  'GET /v1/apps/{id}/logs':                'Read the end of what an app printed, of one of its VMs',
  'GET /v1/apps/{id}/logs/search':         'Search the saved logs of an app, over all its VMs',
  'GET /v1/apps/{id}/logs/summary':        'Count the saved logs of an app by level, over time',
  'GET /v1/apps/{id}/requests':            'Requests, errors and latency of an app over time',
  'GET /v1/apps/{id}/telemetry':           'How long an app\'s logs and metrics are kept, and what was left out today',
  'POST /v1/apps/{id}/vms/{vm}/exec':      'Run a command in this VM of an app',
  'GET /v1/apps/{id}/vms/{vm}/logs':       'Read the end of what an app printed in this VM',
  'GET /v1/apps/{id}/metrics':             'Get an app\'s CPU (average over its VMs), memory (their sum) and disk (the fullest)',
  'GET /v1/apps/{id}/traces':              'List the requests an app\'s traces tell of',
  'GET /v1/apps/{id}/traces/{trace}':      'Get one trace of an app, with its spans',
  'GET /v1/sandboxes/{id}/usage':          'Get billed resource usage for a sandbox',
  'GET /v1/sandboxes/{id}/agent':          'Get guest agent version and status',
  'POST /v1/sandboxes/{id}/agent/upgrade': 'Upgrade the guest agent inside a sandbox',
  'PATCH /v1/sandboxes/{id}/env':          'Update environment variables on a sandbox',
  'POST /v1/sandboxes/{id}/expose':        'Expose an HTTP or TCP port on a sandbox',
  'DELETE /v1/sandboxes/{id}/expose/{port}': 'Close an exposed port',
  'POST /v1/sandboxes/{id}/expose/revoke': 'Revoke preview tokens for exposed ports',
  'GET /v1/sandboxes/{id}/network':        'Get sandbox network egress policy',
  'POST /v1/sandboxes/{id}/network':       'Set sandbox network egress policy',
  'POST /v1/sandboxes/{id}/egress-policy': 'Set CIDR-level egress allow/deny rules (legacy)',
  'POST /v1/sandboxes/{id}/ssh-keys':      'Install SSH authorized keys in a sandbox',
  'GET /v1/sandboxes/{id}/keys':           'List sandbox-scoped API keys',
  'POST /v1/sandboxes/{id}/keys':          'Create a sandbox-scoped API key',
  'DELETE /v1/sandboxes/{id}/keys/{keyId}': 'Revoke a sandbox-scoped API key',
  'GET /v1/sandboxes/{id}/schedules':      'List scheduled lifecycle actions for a sandbox',
  'POST /v1/sandboxes/{id}/schedules':     'Schedule a lifecycle action on a sandbox',
  'DELETE /v1/sandboxes/{id}/schedules/{scheduleId}': 'Cancel a scheduled lifecycle action',
  'GET /v1/sandboxes/{id}/secrets':        'List secrets bound to a sandbox',
  'PUT /v1/sandboxes/{id}/secrets':        'Bind or update secrets on a sandbox',
  'DELETE /v1/sandboxes/{id}/secrets/{alias}': 'Unbind a secret from a sandbox',
  'GET /v1/sandboxes/{id}/volumes':        'List volumes mounted on a sandbox',
  'GET /v1/sandboxes/{id}/volumes/{mount}': 'Get a mounted volume\'s status',
  'POST /v1/sandboxes/{id}/volumes/{mount}': 'Attach a volume to a sandbox',
  'DELETE /v1/sandboxes/{id}/volumes/{mount}': 'Detach a volume from a sandbox',
  'POST /v1/sandboxes/{id}/volumes/{mount}/commit': 'Commit a mounted Disk\'s changes',
  'POST /v1/sandboxes/{id}/volumes/{mount}/pull': 'Pull latest committed volume state into a mount',
  'POST /v1/sandboxes/{id}/runner/finish': 'Finish and tear down a CI runner sandbox',
  'POST /v1/sandboxes/{id}/move':          'Retired (returns 410 Gone)',
  'PUT /v1/sandboxes/{id}/files/atomic':   'Atomically write a file (write temp + rename)',

  // Templates
  'GET /v1/templates':                     'List templates (org-owned and global)',
  'POST /v1/templates':                    'Register a template (admin only)',
  'GET /v1/templates/{id}':                'Get template details and build logs',
  'PATCH /v1/templates/{id}':              'Update template defaults, version, ready command or entrypoint',
  'DELETE /v1/templates/{id}':             'Delete a template',
  'POST /v1/templates/from-image':         'Build a template from an OCI container image',
  'POST /v1/templates/from-spec':          'Build a template from a declarative step specification',
  'POST /v1/templates/from-build/presign': 'Get a presigned upload URL for a Dockerfile build context',
  'POST /v1/templates/from-build':         'Build a template from an uploaded Dockerfile context',
  'POST /v1/templates/from-snapshot':      'Create a template from a sandbox snapshot',
  'POST /v1/templates/from-patch':         'Create a template by patching files into an existing template',
  'POST /v1/templates/{id}/derive':        'Derive a stateful template from a parent template',
  'POST /v1/templates/{id}/prepare':       'Prepare a template in another region',
  'POST /v1/templates/{id}/materialize':   'Materialize a template onto a host in a region',
  'POST /v1/templates/{id}/cancel':        'Cancel an in-progress template build',

  // Volumes
  'GET /v1/volumes':                       'List volumes',
  'POST /v1/volumes':                      'Create a Drive or a Disk',
  'GET /v1/volumes/limits':                'Get organization volume quotas and limits',
  'POST /v1/volumes/s3-credentials':       'Mint S3-compatible credentials for volumes',
  'POST /v1/volumes/sources/test':         'Test connectivity to an external S3/R2/GCS bucket',
  'GET /v1/volumes/{v}':                   'Get volume details',
  'PUT /v1/volumes/{v}':                   'Create or get a named volume (idempotent)',
  'PATCH /v1/volumes/{v}':                 'Update volume name, sync mode, durability or retention',
  'DELETE /v1/volumes/{v}':                'Delete a volume',
  'POST /v1/volumes/{v}/commit':           'Commit a volume\'s current state',
  'GET /v1/volumes/{v}/commits':           'List volume commit history',
  'GET /v1/volumes/{v}/commits/{ref}':     'Get a single volume commit by ID or tag',
  'GET /v1/volumes/{v}/conflicts':         'List sync or merge conflicts on a volume',
  'GET /v1/volumes/{v}/diff':              'Diff two commits on a volume',
  'POST /v1/volumes/{v}/fork':             'Fork a volume (copy-on-write)',
  'POST /v1/volumes/{v}/restore':          'Restore a volume to an earlier commit',
  'GET /v1/volumes/{v}/health':            'Check volume replication and storage health',
  'POST /v1/volumes/{v}/heartbeat':        'Extend a temporary volume\'s lease',
  'GET /v1/volumes/{v}/mounts':            'List active mounts for a volume',
  'GET /v1/volumes/{v}/mounts/{mount}/wait': 'Wait for a volume mount to reach a state',
  'GET /v1/volumes/{v}/wait':              'Wait for a volume to become ready',
  'GET /v1/volumes/{v}/usage':             'Get volume storage usage',
  'GET /v1/volumes/{v}/tags':              'List tags on a volume',
  'PUT /v1/volumes/{v}/tags/{tag}':        'Create or move a tag on a volume commit',
  'DELETE /v1/volumes/{v}/tags/{tag}':     'Delete a volume tag',
  'POST /v1/volumes/{v}/redactions':       'Redact commits from a volume\'s history',
  'GET /v1/volumes/{v}/redactions/{id}':   'Get status of a volume redaction job',
  'GET /v1/volumes/{v}/s3-config':         'Get S3 CORS, lifecycle and upload settings for a volume',
  'PUT /v1/volumes/{v}/s3-config':         'Replace S3 CORS, lifecycle and upload settings for a volume',
  'PATCH /v1/volumes/{v}/s3-config':       'Update S3 CORS, lifecycle or upload settings for a volume',
  'GET /v1/volumes/{v}/source':            'Get external bucket sync configuration',
  'POST /v1/volumes/{v}/source':           'Connect an external S3/R2/GCS bucket to a volume',
  'DELETE /v1/volumes/{v}/source':         'Disconnect the external bucket from a volume',
  'POST /v1/volumes/{v}/source/test':      'Test the connected external bucket',
  'POST /v1/volumes/{v}/source/sync':      'Start an import, export or verify sync run',
  'POST /v1/volumes/{v}/source/cancel':    'Cancel an active bucket sync run',
  'GET /v1/volumes/{v}/source/runs':       'List bucket sync runs for a volume',
  'GET /v1/volumes/{v}/files':             'List files in a volume directory',
  'PATCH /v1/volumes/{v}/files':           'Update file or directory permissions and mtime (Drives)',
  'DELETE /v1/volumes/{v}/files':          'Delete a file or directory from a volume',
  'GET /v1/volumes/{v}/files/content':     'Download a file from a volume',
  'PUT /v1/volumes/{v}/files/content':     'Upload a file directly to a volume',
  'GET /v1/volumes/{v}/files/stat':        'Stat a path in a volume',
  'POST /v1/volumes/{v}/files/folder':     'Create a folder in a volume',
  'POST /v1/volumes/{v}/files/copy':       'Copy a file or folder within a volume',
  'POST /v1/volumes/{v}/files/move':       'Move or rename a file or folder within a volume',
  'POST /v1/volumes/{v}/files/symlink':    'Create or replace a symlink in a Drive',
  'GET /v1/volumes/{v}/files/usage':       'Get file count and byte size under a volume path',
  'GET /v1/volumes/{v}/files/upload':      'List active chunked uploads on a volume',
  'POST /v1/volumes/{v}/files/upload':     'Start a chunked file upload to a volume',
  'PUT /v1/volumes/{v}/files/upload/{uploadId}/blocks/{sha}': 'Upload a content-addressed block for a chunked upload',
  'POST /v1/volumes/{v}/files/upload/{uploadId}/commit': 'Commit a chunked upload into the volume',
  'DELETE /v1/volumes/{v}/files/upload/{uploadId}': 'Abort an active chunked upload',

  // Browsers
  'GET /v1/browsers':                      'List browser sessions',
  'POST /v1/browsers':                     'Create a hardware-isolated browser session',
  'GET /v1/browsers/{id}':                 'Get browser session details and status',
  'DELETE /v1/browsers/{id}':              'Delete a browser session',
  'POST /v1/browsers/{id}/pause':          'Pause a browser session',
  'POST /v1/browsers/{id}/resume':         'Resume a paused browser session',
  'POST /v1/browsers/{id}/cdp-url':        'Mint a Chrome DevTools Protocol (CDP) WebSocket URL',
  'POST /v1/browsers/{id}/live-url':       'Create a live interactive view link for a browser',
  'DELETE /v1/browsers/{id}/live-url/{link}': 'Revoke a live interactive view link',
  'POST /v1/browsers/{id}/handoff':        'Start a human-in-the-loop handoff session',
  'POST /v1/browsers/{id}/handoff/complete': 'Complete a human-in-the-loop handoff session',
  'POST /v1/browsers/{id}/login':          'Fill and submit a stored credential in the browser',
  'POST /v1/browsers/{id}/load-profile':   'Load a saved browser profile into a running browser',
  'POST /v1/browsers/{id}/save-profile':   'Save the running browser\'s state into a profile',
  'GET /v1/browsers/{id}/events':          'List events for a browser session',
  'GET /v1/browsers/events':               'List browser events across the organization',
  'GET /v1/browsers/limits':               'Get organization browser concurrency and quota limits',
  'POST /v1/browsers/template':            'Ensure the organization\'s browser template is ready',
  'GET /v1/browsers/profiles':             'List browser profiles',
  'POST /v1/browsers/profiles':            'Create a browser profile',
  'GET /v1/browsers/profiles/{id}':        'Get a browser profile',
  'PATCH /v1/browsers/profiles/{id}':      'Update a browser profile',
  'DELETE /v1/browsers/profiles/{id}':     'Delete a browser profile',
  'GET /v1/browsers/profiles/{id}/state':  'Export a browser profile\'s storage state',
  'PUT /v1/browsers/profiles/{id}/state':  'Import a browser profile\'s storage state',
  'GET /v1/browsers/profiles/{id}/archive': 'Download a browser profile archive',
  'PUT /v1/browsers/profiles/{id}/archive': 'Upload a browser profile archive',
  'DELETE /v1/browsers/profiles/{id}/lease': 'Release an exclusive lease on a browser profile',
  'POST /v1/browsers/profiles/{id}/rollback': 'Roll back a browser profile to an earlier version',
  'GET /v1/browsers/profiles/{id}/usage':  'Get storage usage for a browser profile',
  'GET /v1/browsers/profiles/{id}/versions': 'List saved versions of a browser profile',
  'GET /v1/browsers/credentials':          'List stored browser credentials',
  'POST /v1/browsers/credentials':         'Store a browser credential',
  'GET /v1/browsers/credentials/{id}':     'Get a stored browser credential (secret redacted)',
  'PATCH /v1/browsers/credentials/{id}':   'Update a stored browser credential',
  'DELETE /v1/browsers/credentials/{id}':  'Delete a stored browser credential',
  'POST /v1/browsers/{id}/credentials':    'Attach a stored credential to a running browser',
  'DELETE /v1/browsers/{id}/credentials/{credential}': 'Detach a credential from a running browser',
  'GET /v1/browsers/extensions':           'List uploaded browser extensions',
  'POST /v1/browsers/extensions':          'Upload a browser extension archive',
  'GET /v1/browsers/extensions/{id}':      'Get browser extension metadata',
  'DELETE /v1/browsers/extensions/{id}':   'Delete a browser extension',
  'GET /v1/browsers/signing-keys':         'List Web Bot Auth signing keys',
  'POST /v1/browsers/signing-keys':        'Create a Web Bot Auth signing key',
  'GET /v1/browsers/signing-keys/{id}':    'Get a Web Bot Auth signing key',
  'DELETE /v1/browsers/signing-keys/{id}': 'Delete a Web Bot Auth signing key',
  'POST /v1/browsers/signing-keys/{id}/rotate': 'Rotate a Web Bot Auth signing key',

  // Secrets
  'GET /v1/deploy/plan':                   'What Deploy to Platinum starts for a GitHub repository (no key needed)',
  'GET /v1/secrets':                       'List organization secrets (metadata only)',
  'POST /v1/secrets':                      'Create a secret',
  'GET /v1/secrets/{id}':                  'Get secret metadata and versions',
  'PATCH /v1/secrets/{id}':                'Update secret metadata or description',
  'DELETE /v1/secrets/{id}':               'Delete a secret',
  'POST /v1/secrets/{id}/versions':        'Add a new version of a secret value',
  'POST /v1/secrets/bindings':             'Create a secret binding rule',
  'DELETE /v1/secrets/bindings/{id}':      'Delete a secret binding rule',

  // Webhooks
  'GET /v1/webhooks':                      'List organization webhooks',
  'POST /v1/webhooks':                     'Create a webhook subscription',
  'PATCH /v1/webhooks/{id}':               'Update a webhook URL, events or enabled state',
  'DELETE /v1/webhooks/{id}':              'Delete a webhook subscription',
  'GET /v1/webhooks/{id}/deliveries':      'List recent delivery attempts for a webhook',
  'POST /v1/webhooks/{id}/deliveries/{dlvId}/retry': 'Retry a failed webhook delivery',
  'POST /v1/webhooks/{id}/test':           'Send a test event to a webhook',

  // Runners
  'GET /v1/runners/status':                'Get CI runner service status for the organization',
  'GET /v1/runners/readyz':                'Check CI runner readiness',
  'GET /v1/runners/overview':              'Get CI runner overview metrics',
  'GET /v1/runners/live':                  'Get currently active CI runner jobs and VMs',
  'GET /v1/runners/labels':                'List supported GitHub Actions runner labels',
  'GET /v1/runners/performance':           'Get CI runner job duration and queue metrics',
  'GET /v1/runners/rightsize':             'Get runner VM sizing recommendations',
  'GET /v1/runners/usage':                 'Get CI runner compute usage',
  'GET /v1/runners/spawn-failures':        'List recent runner VM spawn failures',
  'GET /v1/runners/installations':         'List connected GitHub App installations',
  'POST /v1/runners/installations/start':  'Start a GitHub App installation flow',
  'POST /v1/runners/installations/callback': 'Complete a GitHub App installation callback',
  'GET /v1/runners/repos':                 'List repositories connected to CI runners',
  'POST /v1/runners/repos/sync':           'Sync repositories from GitHub installations',
  'PATCH /v1/runners/repos/{owner}/{repo}': 'Update CI runner settings for a repository',
  'GET /v1/runners/runs':                  'List CI workflow runs',
  'GET /v1/runners/runs/facets':           'Get filter facets for CI workflow runs',
  'GET /v1/runners/runs/summary':          'Get aggregate summary of CI workflow runs',
  'GET /v1/runners/runs/{id}':             'Get details of a single CI workflow run',
  'GET /v1/runners/jobs/{id}/logs':        'Get logs for a CI runner job',
  'GET /v1/runners/jobs/{id}/resources':   'Get CPU/memory telemetry for a CI runner job',
  'GET /v1/runners/vms':                   'List active CI runner VMs',
  'DELETE /v1/runners/vms/{sandboxId}/hold': 'Release a debug hold on a runner VM',
  'GET /v1/runners/vms/{sandboxId}/shell': 'Open a debug shell connection to a held runner VM',
  'GET /v1/runners/caches':                'List CI runner build caches',
  'DELETE /v1/runners/caches/{tag}':       'Delete a CI runner build cache by tag',
  'GET /v1/runners/sticky':                'List sticky runner disks',
  'DELETE /v1/runners/sticky/disks/{id}':  'Delete a sticky runner disk',
  'POST /v1/runners/migrate/plan':         'Generate a workflow migration plan for Platinum runners',
  'POST /v1/runners/migrate':              'Apply a workflow migration for Platinum runners',
  'POST /v1/runners/migrate/pr':           'Open a GitHub PR migrating workflows to Platinum runners',
  'GET /v1/runners/tests/summary':         'Get test analytics summary across runs',
  'GET /v1/runners/tests/cases/{id}':      'Get history for a single test case',
  'GET /v1/runners/tests/quarantine':      'List quarantined flaky tests',
  'PUT /v1/runners/tests/cases/{id}/quarantine': 'Quarantine or unquarantine a test case',
  'GET /v1/runners/tests/settings':        'Get test analytics and quarantine settings',
  'PATCH /v1/runners/tests/settings':      'Update test analytics and quarantine settings',
  'POST /v1/runners/tests/upload':         'Upload JUnit/test results for a runner job',
  'POST /v1/runners/webhook/github':       'GitHub Actions webhook receiver',
};

function operationId(method: string, path: string): string {
  const words = path.replace(/[{}]/g, '').split('/').filter(Boolean);
  const camel = words.map((w, i) => (i === 0 ? w : w.charAt(0).toUpperCase() + w.slice(1))).join('').replace(/[^a-zA-Z0-9]/g, '');
  const base = camel || 'root';
  return method.toLowerCase() + base.charAt(0).toUpperCase() + base.slice(1);
}

/** Deduped list of real HTTP operations the app serves (skips ALL/HEAD/OPTIONS +
 * non-API static routes). `hidden` is a list of path prefixes to OMIT entirely —
 * used to keep flag-disabled feature namespaces (e.g. /v1/apps when
 * flags.apps_enabled is off) out of the spec + generated SDKs, so a disabled
 * feature is invisible, not just 404. Prefixes come from the caller (server.ts),
 * which owns the flags, so this module stays DB-free. */
export function liveOps(app: Hono<any>, hidden: string[] = []): LiveOp[] {
  const seen = new Set<string>();
  const out: LiveOp[] = [];
  for (const r of (app as any).routes as Array<{ method: string; path: string }>) {
    const method = r.method.toUpperCase();
    if (method === 'ALL') {
      // A wildcard handler serving operations the registry names.
      for (const op of WILDCARD_OPERATIONS[toOpenApiPath(r.path).path] ?? []) {
        const [m, p] = op.split(' ');
        if (seen.has(op) || hidden.some((h) => p === h || p.startsWith(h + '/'))) continue;
        seen.add(op);
        out.push({ method: m, path: p, params: [] });
      }
      continue;
    }
    if (!HTTP_METHODS.has(method)) continue;
    const { path, params } = toOpenApiPath(r.path);
    if (!isApiRoute(path)) continue;
    if (hidden.some((p) => path === p || path.startsWith(p + '/'))) continue;
    const key = `${method} ${path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ method, path, params });
  }
  return out;
}

/** The schemas these paths use, and those they use in turn. No others: a schema by itself would tell of what is hidden. */
function schemasOf(paths: unknown): Record<string, unknown> {
  const used = new Set<string>();
  const add = (x: unknown) => {
    for (const [, name] of (JSON.stringify(x) ?? '').matchAll(/"#\/components\/schemas\/([^"]+)"/g)) {
      if (used.has(name!)) continue;
      used.add(name!);
      add(COMPONENTS[name!]);
    }
  };
  add(paths);
  return Object.fromEntries(Object.entries(COMPONENTS).filter(([name]) => used.has(name)));
}

export function generateOpenApi(app: Hono<any>, hidden: string[] = []): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const { method, path, params } of liveOps(app, hidden)) {
    const m = method.toLowerCase();
    const key = `${method} ${path}`;
    const { security, asks } = apiKeyOf(key);
    const pathParams = params.map((name) => ({ name, in: 'path', required: true, schema: { type: 'string' } }));
    const parameters = [...pathParams, ...(QUERY_PARAMS[key] ?? []), ...(HEADER_PARAMS[key] ?? [])];
    const reqBody = REQUEST_BODIES[key];
    // Responses: typed from the registry when present, else the generic 200.
    const responses = documentedResponses(key);
    if (asks) responses['401'] = { description: 'Unauthorized' };
    (paths[path] ??= {})[m] = {
      tags: [tagFor(path)],
      summary: SUMMARIES[key] ?? key,
      operationId: operationId(method, path),
      // Volume operations that left the public reference (vol/publicApi.ts): still served, marked.
      ...(DEPRECATED_VOLUME_OPERATIONS[key] ? { deprecated: true, description: `Deprecated. Use instead: ${DEPRECATED_VOLUME_OPERATIONS[key]}.` } : {}),
      ...(parameters.length ? { parameters } : {}),
      ...(reqBody ? { requestBody: { content: { [REQUEST_MEDIA_TYPES[key] ?? 'application/json']: { schema: reqBody } } } } : {}),
      ...(security ? { security } : {}),
      responses,
    };
  }
  const sortedPaths: Record<string, Record<string, unknown>> = {};
  for (const p of Object.keys(paths).sort()) sortedPaths[p] = paths[p];
  return {
    openapi: '3.1.0',
    info: INFO,
    servers: SERVERS,
    security: [{ bearerAuth: [] }],
    components: {
      securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } },
      schemas: schemasOf(sortedPaths),
    },
    paths: sortedPaths,
  };
}

/** Every operation the app serves (for tests / diagnostics). */
export function routeCoverage(app: Hono<any>) {
  const live = liveOps(app);
  return { total: live.length, operations: live.map((o) => `${o.method} ${o.path}`).sort() };
}
