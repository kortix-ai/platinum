// OpenAPI body/response/query overlay for the client-facing endpoints.
//
// generate.ts derives every path/method/param/auth from the live Hono route
// table but emits no request/response bodies. This registry supplies those,
// keyed "METHOD path" (OpenAPI-style, e.g. "POST /v1/sandboxes/{id}/exec") —
// the SAME key space and graceful-degradation contract as the SUMMARIES map:
// an entry whose route disappears is simply unused, never wrong.
//
// Request/response schemas are hand-authored JSON Schema. They intentionally do
// NOT import the runtime zod validators from api/sandboxes: that module pulls in
// the DB + guest-agent stack, which would make this registry (and the DB-free
// emit-openapi script + the boot generator) drag in the whole server. The create
// body is curated to one canonical key per option (the runtime still accepts the
// dual-key E2B aliases ram_mb/ramMb, env/envVars). Responses have no zod to reuse
// anyway — handlers return untyped c.json(); verify/spec-contract.sh guards them.
// A future refinement could source request bodies from a zod-only schema module.

import { API_SANDBOX_STATES } from '../sandboxState';
import { METADATA_FILTER_MAX_KEYS, METADATA_KEY_MAX, METADATA_MAX_KEYS, METADATA_VALUE_MAX } from '../browsers/metadata';
import { CONVERT_TARGETS } from '../vol/convertTargets';

type JSON = Record<string, unknown>;
const ref = (name: string): JSON => ({ $ref: `#/components/schemas/${name}` });

// A browser's or a saved profile's owner tags (browsers/metadata.ts).
const OwnerMetadata = (extra = ''): JSON => ({
  type: 'object',
  additionalProperties: { type: 'string', minLength: 1, maxLength: METADATA_VALUE_MAX },
  maxProperties: METADATA_MAX_KEYS,
  description: `String tags, such as the id of the end user a platform runs this for. At most ${METADATA_MAX_KEYS} keys of `
    + `1-${METADATA_KEY_MAX} characters from A-Z a-z 0-9 _ . : -, values of 1-${METADATA_VALUE_MAX} characters, 16 KiB in all.${extra}`,
});
// metadata[key]=value on a list: exact match on each pair, all of them.
const metadataFilterParam = (what: string): JSON => ({
  name: 'metadata', in: 'query', required: false, style: 'deepObject', explode: true,
  schema: { type: 'object', additionalProperties: { type: 'string', minLength: 1 }, maxProperties: METADATA_FILTER_MAX_KEYS },
  description: `metadata[key]=value: only ${what} whose metadata has every pair given, each value exactly. `
    + `At most ${METADATA_FILTER_MAX_KEYS} keys; any other metadata parameter is a 400.`,
});

// Inline image spec (mirror of ImageSpecZ input).
const ImageSpec: JSON = {
  type: 'object',
  properties: {
    base_image: { type: 'string' },
    steps: { type: 'array', items: { type: 'object', additionalProperties: true } },
    entrypoint: { type: 'string' },
    ready_cmd: { type: 'string' },
    default_cpu: { type: 'integer' },
    default_ram_mb: { type: 'integer' },
    default_disk_gb: { type: 'integer' },
    size_mb: { type: 'integer' },
  },
  required: ['base_image'],
};

// An app's variables as they are shown (apps/env.ts maskEnv).
const APP_ENV: JSON = { type: 'object', additionalProperties: { type: 'object', properties: { secret: { type: 'boolean' }, value: { type: 'string', description: 'Absent for a secret.' } }, required: ['secret'] } };
/** The same as they are set (apps/env.ts EnvInZ): `edit` also takes what leaves one as it is, or removes it. */
const appEnvIn = (edit: boolean, description: string): JSON => {
  const value: JSON = { type: 'object', properties: { value: { type: 'string', maxLength: 65536 }, secret: { type: 'boolean', description: 'It is stored encrypted and never shown again.' } }, required: ['value'] };
  return {
    type: 'object', propertyNames: { pattern: '^[A-Za-z_][A-Za-z0-9_]*$', maxLength: 256 }, description,
    additionalProperties: edit ? { oneOf: [value, { type: 'object', description: 'Leaves it as it is stored.', properties: { keep: { type: 'boolean', enum: [true] } }, required: ['keep'], additionalProperties: false }, { type: 'null', description: 'Removes it.' }] } : value,
  };
};
const APP_VOLUMES_IN: JSON = {
  type: ['object', 'null'], description: 'By the path in the app: a volume, or one with options. One that is mounted writable must be a shared volume. null or {}: none.',
  additionalProperties: { oneOf: [{ type: 'string', description: 'Its name or id.' }, { type: 'object', properties: {
    volume: { type: 'string', description: 'Its name or id.' }, read_only: { type: 'boolean' }, subdir: { type: 'string', description: 'The folder in the volume that is mounted, in place of all of it.' },
  }, required: ['volume'], additionalProperties: false }] },
};
/** What a new app and a change of one both take (api/apps.ts CreateBody, PatchBody); a change can also put a size back to the usual one with null. */
const appFields = (edit: boolean): Record<string, JSON> => {
  const size = (maximum: number, description: string): JSON => ({ type: edit ? ['integer', 'null'] : 'integer', maximum, description });
  return {
    name: { type: edit ? ['string', 'null'] : 'string', maxLength: 128 },
    source: edit ? { oneOf: [ref('AppSource'), { type: 'object', description: 'Removes the login of its image, which stays as it is.', properties: { kind: { type: 'string', enum: ['image'] }, token: { type: 'null' } }, required: ['kind', 'token'], additionalProperties: false }] } : ref('AppSource'),
    port: { type: 'integer', minimum: 1, maximum: 65535, description: 'Where the app listens for HTTP.' + (edit ? '' : ' Required of an app from an image or an uploaded folder, unless its `access_mode` is `none` and no health path is given. From a repository: what its Dockerfile exposes, or 3000.') },
    health_path: { type: ['string', 'null'], minLength: 1, maxLength: 512, description: 'A release is asked this before it serves, and has to answer 2xx or 3xx. null: it is not asked over HTTP.' + (edit ? '' : ' Not sent: `/`, or null for an app with neither an address nor a port.') },
    health_cmd: { type: ['array', 'null'], items: { type: 'string', maxLength: 4096 }, minItems: 1, maxItems: 64, description: 'A command that is run in the app\'s VM in place of asking its health path: the app is well when it exits 0. The program and its arguments, not a shell line. null: none. With neither this nor a health path, the app is well while its program runs.' },
    ports: { type: ['object', 'null'], maxProperties: 1, propertyNames: { pattern: '^[a-z0-9]+(-[a-z0-9]+)*$' }, additionalProperties: { type: 'integer', minimum: 1, maximum: 65535 }, description: 'One more port that it answers on, by a name that becomes part of its address: {"admin": 9000}. Who may open the app may open it too. null or {}: none.' },
    health_allow_auth: { type: 'boolean', description: 'Its health path may also answer 401 or 403: for an app that asks for a login on every path.' },
    release_cmd: { type: ['array', 'null'], items: { type: 'string', minLength: 1, maxLength: 4096 }, minItems: 1, maxItems: 64, description: 'A command that is run once for each release before it serves, in a VM of its own: a database migration, say. The program and its arguments, not a shell line. If it fails, the release does not go live. null: none.' },
    start_cmd: { type: ['array', 'null'], items: { type: 'string', maxLength: 4096 }, minItems: 1, maxItems: 64, description: 'What the app is started with in place of its image\'s command: the program and its arguments, not a shell line. null: the image\'s own.' },
    auto_deploy: { type: 'boolean', ...(edit ? {} : { default: true }), description: 'A push to the branch of an app that is built from a repository deploys it.' },
    watch_paths: { type: 'array', items: { type: 'string', maxLength: 200 }, maxItems: 20, description: 'The folders and files of its repository that a push has to touch to be deployed, such as `apps/web`. Empty: every push is.' },
    runtime_env: appEnvIn(edit, 'The variables that the app runs with.'),
    build_env: appEnvIn(edit, 'The variables that it is built with.'),
    cpu: size(16, 'vCPUs of each VM. 1 when it is not set.'),
    ram_mb: size(32768, 'Memory of each VM. 512 when it is not set.'),
    disk_gb: size(100, 'Disk of each VM. 2 when it is not set.'),
    sleep_after_minutes: { type: ['integer', 'null'], minimum: 0, maximum: 1440, description: 'After so long without a visit it sleeps, and the next visit wakes it. 0 or null: it is always on.' },
    replicas: { type: 'integer', minimum: 1, maximum: 10, ...(edit ? {} : { default: 1 }), description: 'How many VMs it runs on, each of the whole size.' + (edit ? ' A change of this alone deploys nothing.' : '') },
    access_mode: { type: 'string', enum: ['public', 'password', 'token', 'none'], ...(edit ? {} : { default: 'public' }), description: 'Who may open its URL: anyone, or who has its password or token. `none`: it has no address, as a worker that nobody visits. A change applies at once, without a release.' },
    access_secret: { type: ['string', 'null'], minLength: 8, maxLength: 512, description: 'The password or the token. It is never shown again.' },
    volumes: APP_VOLUMES_IN,
  };
};

const APP_SLUG: JSON = { type: 'string', minLength: 1, maxLength: 63, pattern: '^[a-z0-9]([a-z0-9-]*[a-z0-9])?$', description: 'Its name in its URL, which nobody else can have. No two hyphens in a row, and no end like -pr-12-1a2b3c4d.' };
const PROJECT_NAME: JSON = { type: 'string', minLength: 1, maxLength: 64, description: 'Every project of the organization has another one.' };
const LOG_TARGET_HEADERS: JSON = { type: 'object', maxProperties: 5, additionalProperties: { type: 'string', maxLength: 2048 }, description: 'Sent with every request, such as {"authorization": "Bearer …"}. Kept encrypted and never shown again.' };

// ── shared component schemas (referenced by $ref) ──
export const COMPONENTS: Record<string, JSON> = {
  AppAlert: {
    type: 'object',
    properties: {
      kind: { type: 'string', enum: ['app_down', 'deploy_failed', 'cpu', 'memory', 'disk'] },
      on: { type: 'boolean' },
      is_default: { type: 'boolean', description: 'Nothing about it was changed, or it was changed back.' },
      threshold: { type: ['number', 'null'], description: 'The limit, in `unit`; null for a kind that measures no number.' },
      unit: { type: ['string', 'null'] },
      for_minutes: { type: ['integer', 'null'], description: 'How long it lasts before it is told of; null for a kind that is a moment.' },
      email: { type: 'boolean', description: 'Told to the organization\'s owners and admins by mail.' },
      webhook: { type: 'boolean', description: 'Told to the organization\'s webhooks.' },
      state: { type: 'string', enum: ['ok', 'firing', 'off', 'no_data'], description: '`no_data`: nothing has been measured yet to judge by.' },
      since: { type: ['string', 'null'], format: 'date-time', description: 'Since when it is in that state, where that is known.' },
      value: { type: ['number', 'null'], description: 'What was measured when it fired.' },
    },
    required: ['kind', 'on', 'is_default', 'threshold', 'unit', 'for_minutes', 'email', 'webhook', 'state', 'since', 'value'],
  },
  AppAlertEvent: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      kind: { type: 'string', enum: ['app_down', 'deploy_failed', 'cpu', 'memory', 'disk'] },
      ref: { type: ['string', 'null'], description: 'For `deploy_failed`, the deployment that failed.' },
      fired_at: { type: 'string', format: 'date-time' },
      resolved_at: { type: ['string', 'null'], format: 'date-time' },
      resolution: { type: ['string', 'null'], enum: ['recovered', 'asleep', 'stopped', 'off', null], description: 'Why it is over; null while it lasts.' },
      value: { type: ['number', 'null'], description: 'For `cpu`, `memory` and `disk`, percent as it fired. When a VM reported nothing it is the least it can be, and `detail` says so.' },
      limit: { type: ['number', 'null'] },
      detail: { type: ['string', 'null'] },
      notices: { type: 'array', description: 'What was told of it.', items: { type: 'object', properties: {
        channel: { type: 'string', enum: ['email', 'webhook'] },
        of: { type: 'string', enum: ['fired', 'resolved'] },
        at: { type: 'string', format: 'date-time' },
        to: { type: 'integer', description: 'How many it is for.' },
        sent: { type: 'integer', description: 'How many of them it was sent to. A webhook counts once its delivery is written; `GET /v1/webhooks/{id}/deliveries` says how that went.' },
        skipped: { type: ['string', 'null'], description: 'Why it is not sent, or not to everybody: `over` before it went out, `newer` when a later alert tells it, `off`, `stopped`, `late` after 24 hours of trying, `no_mail` where mail is not set up, `nobody` to send it to, `untold` when nobody was told that it fired.' },
      }, required: ['channel', 'of', 'at', 'to', 'sent', 'skipped'] } },
    },
    required: ['id', 'kind', 'ref', 'fired_at', 'resolved_at', 'resolution', 'value', 'limit', 'detail', 'notices'],
  },
  AppLogTarget: {
    type: 'object',
    description: 'A place the log lines of apps are sent to. Its address and headers are not shown again: `host` and `header_names` say which it is. The counts are of the region that is asked.',
    properties: {
      id: { type: 'string' },
      format: { type: 'string', enum: ['otlp', 'jsonl'] },
      host: { type: 'string' },
      header_names: { type: 'array', items: { type: 'string' } },
      app_id: { type: ['string', 'null'], description: 'Null: all apps of the organization, also those to come.' },
      status: { type: 'string', enum: ['ok', 'failing', 'off', 'no_data'], description: '`failing`: the last try failed; lines wait and are sent later. `off`: it took nothing for 3 days and is not tried any more, until it is changed. `no_data`: there was no line for it yet.' },
      since: { type: ['string', 'null'], format: 'date-time' },
      http_status: { type: ['integer', 'null'], description: 'What the target last answered; null when it gave no answer.' },
      error: { type: ['string', 'null'], enum: ['address', 'name', 'timeout', 'certificate', 'unreachable', 'key', null], description: 'Why there was no answer. `address`: it leads to an address that is private, or ours. `name`: its name was not found. `key`: we cannot read the stored address any more; send it again.' },
      last_sent_at: { type: ['string', 'null'], format: 'date-time' },
      sent_lines: { type: 'integer' },
      sent_bytes: { type: 'integer', description: 'Before they were compressed.' },
      dropped_lines: { type: 'integer', description: 'Lines that were never sent: 24 hours or 64 MiB waited already, or the target refused them. A line in the target says so too, where it was our doing.' },
      waiting_bytes: { type: 'integer' },
      oldest_waiting_at: { type: ['string', 'null'], format: 'date-time' },
      created_at: { type: 'string', format: 'date-time' },
      updated_at: { type: 'string', format: 'date-time' },
    },
    required: ['id', 'format', 'host', 'header_names', 'app_id', 'status', 'since', 'http_status', 'error', 'last_sent_at', 'sent_lines', 'sent_bytes', 'dropped_lines', 'waiting_bytes', 'oldest_waiting_at', 'created_at', 'updated_at'],
  },
  // Runners as compute (runners/apiRunner.ts, runners/apiCaches.ts).
  RunnerSpec: {
    type: 'object', additionalProperties: false, required: ['size'],
    description: 'Make this sandbox a runner VM. The server fills template (the promoted runner image), cpu/ram_mb/disk_gb (the size), '
      + 'pool (the runner pool, falling back to the general fleet; no per-organization grant needed), no auto stop/archive/backups, '
      + 'the mining-pool egress deny list and metadata.runner = "api". A runner create may not also set template, image, cpu, ram_mb, '
      + 'disk_gb, gpus, gpu_type, pool, pool_fallback, auto_stop_minutes, auto_archive_days, auto_delete_days, root_volume, runtime, worker or '
      + 'scratch_gb (400 runner_field_conflict). The organization\'s caps still apply, counted across every region it may use '
      + '(live runners: 429 runner_limit or runner_limit_reached; 503 runner_limit_unverified when another region could not be counted, '
      + 'retry). The mining-pool deny entries come first in network.deny_out and are never dropped: a caller deny list with no room '
      + 'left for them is 400 runner_network_full, and an allow_out entry covering one is 400 runner_network_conflict. The same holds '
      + 'after create: POST /v1/sandboxes/{id}/network and /egress-policy keep them on a runner VM, with the same two refusals. A retry '
      + 'with the same Idempotency-Key whose sandbox is live gets that sandbox back (replayed), before any cap, including one refused at '
      + 'a cap while its first try committed.',
    properties: {
      size: { type: 'string', enum: ['2vcpu', '4vcpu', '8vcpu', '16vcpu', '32vcpu'], description: '4 GB of memory per vCPU; disk is the runner image plus 14 GB free per 2 vCPU. A size past the per-sandbox caps (cpu 16, ram 32 GB and disk 100 GB without a root volume, and the plan\'s) is refused.' },
      image: { type: 'string', enum: ['ubuntu-2404', 'ubuntu-2204'], default: 'ubuntu-2404' },
      caches: {
        type: 'array', maxItems: 8, items: ref('RunnerCacheRequest'),
        description: 'Named caches: each VM mounts its own copy of the cache at path. POST /v1/sandboxes/{id}/runner/finish with success true makes the copies the caches\' next versions (last finish wins); anything else discards them.',
      },
      ttl_seconds: { type: 'integer', minimum: 60, maximum: 86400, default: 3600, description: 'Hard lifetime: the VM is deleted past it. Same as the top-level ttl_seconds; send one.' },
    },
  },
  RunnerCacheRequest: {
    type: 'object', additionalProperties: false, required: ['tag', 'path'],
    properties: {
      tag: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$', description: 'The cache, per organization. Made on first use (empty).' },
      path: { type: 'string', description: 'Absolute mount path in the VM (volume mount rules: not under /var, no overlap with other mounts).' },
      size_gb: { type: 'integer', minimum: 1, maximum: 1000, description: 'The room this VM\'s copy has: it is made at (or, from an existing version, grown to) the smallest volume size class that holds size_gb (10, 50, 100, 250, 500 or 1024 GiB). A copy cannot grow while it is mounted. Past the organization\'s per-volume limit: 400 cache_size_over_limit. Absent: the size a new volume or fork of the organization gets, growing on demand between runs.' },
    },
  },
  RunnerCache: {
    type: 'object',
    properties: {
      tag: { type: 'string' }, path: { type: 'string' },
      volume_id: { type: ['string', 'null'], description: 'The cache version this VM\'s copy started from; null when the cache had none (first use).' },
      fork_volume_id: { type: 'string', description: 'This VM\'s own copy, mounted at path.' },
    },
    required: ['tag', 'path', 'volume_id', 'fork_volume_id'],
  },
  RunnerInfo: {
    type: 'object',
    properties: {
      size: { type: 'string' }, image: { type: 'string' },
      expires_at: { type: 'string', format: 'date-time' },
      caches: { type: 'array', items: ref('RunnerCache') },
    },
    required: ['size', 'image', 'expires_at', 'caches'],
  },
  RunnerFinished: {
    type: 'object',
    properties: {
      id: { type: 'string' }, success: { type: 'boolean' }, deleted: { type: 'boolean' },
      finished_at: { type: 'string', format: 'date-time' },
      caches: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            tag: { type: 'string' }, path: { type: 'string' }, fork_volume_id: { type: 'string' },
            outcome: { type: 'string', enum: ['promoting', 'discarding'], description: 'promoting: becomes the cache\'s next version once the VM\'s mount has saved, unless a later finish already won.' },
            reason: { type: 'string' },
          },
        },
      },
      error: { type: 'string' }, code: { type: 'string', description: 'delete_failed (502): the VM could not be deleted; the verdict on its caches stands and its ttl still deletes it.' },
    },
    required: ['id', 'success', 'deleted', 'caches'],
  },
  RunnerLive: {
    type: 'object',
    description: 'The organization\'s live runner VMs and its runner limits. This region\'s by default; with ?regions=all every region it may use, and `regions.unavailable` names any that did not answer.',
    properties: {
      region: { type: ['string', 'null'], description: 'The region that answered.' },
      api_runners: { type: 'integer', description: 'Live runner VMs made through POST /v1/sandboxes with `runner`.' },
      runners: { type: 'integer', description: 'Those plus the organization\'s live GitHub runner VMs.' },
      limits: ref('RunnerLimits'),
      regions: ref('RunnerLiveRegions'),
    },
    required: ['region', 'api_runners', 'runners', 'limits'],
  },
  RunnerLimits: {
    type: 'object',
    properties: {
      api_runners: { type: 'integer', description: 'The most API runner VMs live at once (429 runner_limit_reached past it).' },
      api_runner_vcpus: { type: 'integer', description: 'The most vCPUs one API runner VM may have (403 runner_size_over_cap).' },
      runners: { type: 'integer', description: 'The most runner VMs of every kind live at once (429 runner_limit).' },
    },
    required: ['api_runners', 'api_runner_vcpus', 'runners'],
  },
  RunnerLiveRegions: {
    type: 'object', description: 'With ?regions=all: the regions that did not answer (their runners are not in the counts).',
    properties: { unavailable: { type: 'array', items: { type: 'string' } } }, required: ['unavailable'],
  },
  RunnerCacheEntry: {
    type: 'object',
    properties: {
      tag: { type: 'string' },
      volume_id: { type: ['string', 'null'], description: 'The current version; null before a first successful finish.' },
      size_gb: { type: ['integer', 'null'] }, used_bytes: { type: ['integer', 'null'] },
      versions: { type: 'integer', description: 'Versions promoted so far.' },
      open_copies: { type: 'integer', description: 'Copies held by runner VMs, not yet settled.' },
      last_used_at: { type: 'string', format: 'date-time' },
      committed_at: { type: ['string', 'null'], format: 'date-time' },
      created_at: { type: 'string', format: 'date-time' },
    },
  },
  BlockedProtocol: { type: 'string', enum: ['tcp', 'udp', 'icmp', 'icmpv6', 'dns', 'other'] },
  BlockedVia: {
    type: 'string', enum: ['proxy', 'firewall', 'dns'],
    description: 'proxy: refused by name on :80/:443. firewall: dropped by address (recorded at up to 10 per second per deny rule, burst 20). dns: a name the policy does not allow.',
  },
  BlockedReason: { type: 'string', enum: ['sandbox_not_running', 'host_unsupported'], description: 'Why live is false.' },
  BlockedConnection: {
    type: 'object',
    description: 'One denied egress destination, aggregated per (destination, port, protocol). Never carries a URL path, a header, a body or a query string.',
    properties: {
      destination: { type: 'string', maxLength: 253, description: 'The SNI or Host name the proxy refused, the DNS name the resolver refused, or the IPv4/IPv6 address the firewall dropped.' },
      port: { type: 'integer', minimum: 0, maximum: 65535, description: '0 for a protocol without ports (ICMP).' },
      protocol: { $ref: '#/components/schemas/BlockedProtocol' },
      via: { $ref: '#/components/schemas/BlockedVia' },
      count: { type: 'integer', minimum: 1 },
      first_seen: { type: 'string', format: 'date-time' },
      last_seen: { type: 'string', format: 'date-time' },
    },
    required: ['destination', 'port', 'protocol', 'via', 'count', 'first_seen', 'last_seen'],
  },
  BlockedConnections: {
    type: 'object',
    description: 'The egress this sandbox\'s network policy denied, newest first. Held in the host-agent\'s memory, at most `capacity` entries per sandbox (the least recently seen is evicted); cleared when the sandbox\'s network interface is created again (start, resume, restore, migrate) and when the host-agent restarts.',
    properties: {
      sandbox_id: { type: 'string' },
      live: { type: 'boolean', description: 'true when the running sandbox\'s host answered. false: see reason.' },
      state: { type: 'string' },
      reason: { $ref: '#/components/schemas/BlockedReason' },
      capacity: { type: 'integer' },
      evicted: { type: 'integer', description: 'Entries evicted since the buffer was created.' },
      firewall_recording: { type: 'boolean', description: 'false: this host cannot record firewall drops (they are still enforced); proxy and DNS refusals are recorded either way.' },
      entries: { type: 'array', items: { $ref: '#/components/schemas/BlockedConnection' } },
    },
    required: ['sandbox_id', 'live', 'state', 'capacity', 'evicted', 'firewall_recording', 'entries'],
  },
  SandboxScheduleRunStatus: {
    type: 'string',
    enum: ['ok', 'failed', 'timed_out', 'error'],
    description: 'ok=exit 0, failed=nonzero exit, timed_out=killed at timeout_s, error=the run could not start or was lost (see error).',
  },
  SandboxScheduleLastRun: {
    type: 'object',
    properties: {
      at: { type: 'string', format: 'date-time' },
      status: ref('SandboxScheduleRunStatus'),
      exit_code: { type: ['integer', 'null'] },
      duration_ms: { type: ['integer', 'null'] },
      error: { type: ['string', 'null'] },
    },
    required: ['at', 'status', 'exit_code', 'duration_ms', 'error'],
  },
  SandboxSchedule: {
    type: 'object',
    description: 'A cron schedule of one sandbox (flags.sandbox_schedules). At each due minute (UTC) the sandbox is started if it is stopped, cmd runs as a managed process with a deadline of timeout_s, and the sandbox is stopped again once the process exits if stop_after is set and the run was what started it. A due minute that finds the last run still going is skipped.',
    properties: {
      id: { type: 'string' },
      sandbox_id: { type: 'string' },
      cron: { type: 'string', description: 'Five fields (minute hour day-of-month month day-of-week) or @hourly/@daily/@weekly/@monthly/@yearly, in UTC.' },
      cmd: { type: 'array', items: { type: 'string' } },
      timeout_s: { type: 'integer' },
      stop_after: { type: 'boolean' },
      next_run_at: { type: 'string', format: 'date-time' },
      running: { type: 'boolean', description: 'A run of this schedule is in progress.' },
      last_run: { oneOf: [ref('SandboxScheduleLastRun'), { type: 'null' }], description: 'The latest finished run (at = when it started); null before the first one finishes.' },
      created_at: { type: 'string', format: 'date-time' },
    },
    required: ['id', 'sandbox_id', 'cron', 'cmd', 'timeout_s', 'stop_after', 'next_run_at', 'running', 'last_run', 'created_at'],
  },
  SandboxKey: {
    type: 'object',
    description: 'An API key confined to one sandbox (scope sandbox:<id>): it acts on that sandbox and its direct children, and creates sandboxes only as its children. Revoking a key revokes every key minted from it.',
    properties: {
      id: { type: 'string' },
      name: { type: 'string' },
      prefix: { type: 'string', description: 'The leading part of the token, to tell keys apart.' },
      scopes: { type: 'array', items: { type: 'string' } },
      sandbox_id: { type: 'string' },
      parent_key_id: { type: ['string', 'null'], description: 'The key that minted this one; null when a session did.' },
      created_at: { type: 'string', format: 'date-time' },
      expires_at: { type: 'string', format: 'date-time' },
    },
    required: ['id', 'name', 'prefix', 'scopes', 'sandbox_id', 'parent_key_id', 'created_at', 'expires_at'],
  },
  SandboxKeyMinted: {
    type: 'object',
    description: 'A new sandbox key with its token. The token is returned once, here, and never again.',
    allOf: [ref('SandboxKey'), { type: 'object', properties: { token: { type: 'string' } }, required: ['token'] }],
  },
  // Live links and the handoff (browsers/live.ts). The enums are named so the generated models
  // name them too, rather than renumbering every other model's.
  BrowserLiveMode: { type: 'string', enum: ['view', 'control', 'drive'], description: 'view: watch. control: watch and send mouse, keys and text. drive: control, and open, close and move tabs on the public web (go to an address, back, forward, stop).' },
  BrowserHandoffStatus: { type: 'string', enum: ['active', 'done', 'failed', 'timeout'] },
  BrowserHandoffBlock: { type: 'string', enum: ['input', 'all'], description: 'What connections made with the browser\'s CDP URL (the agent\'s) lose while a handoff is active. Live links are not held.' },
  BrowserLiveUrl: {
    type: 'object',
    description: 'A live link: the browser\'s screen for someone who must not hold its CDP URL. The scope is enforced by the control plane, '
      + 'not by the page: a view link watches; a control link also sends mouse, keys and text. Neither can run script, read cookies, storage or '
      + 'network traffic, or navigate to a new URL. It dies at expires_at (for new connections), on DELETE, and on POST /cdp-url {rotate}.',
    properties: {
      id: { type: 'string', description: 'lvl_<ulid>: DELETE /v1/browsers/{id}/live-url/{link} revokes it.' },
      mode: ref('BrowserLiveMode'),
      url: { type: 'string', description: 'The page to show or embed in an iframe (<web app>/live#<cdp_url>). The link rides in the fragment, which no server sees.' },
      cdp_url: { type: 'string', description: 'wss://… The same link as a CDP WebSocket URL, for a viewer of your own. Commands outside the scope answer a CDP error.' },
      screen_url: {
        type: ['string', 'null'],
        description: 'wss://… A headful browser\'s whole screen for the same link: an RFB (VNC) stream inside a WebSocket (subprotocol `binary`), '
          + 'for noVNC or any RFB 3.8 client. It carries the screen only: keys and pointer sent on it never reach the browser; a control link sends input '
          + 'over cdp_url (Input.dispatch*), which reaches the page only. No clipboard either way. null for a headless browser, whose view is the CDP '
          + 'screencast; for a drive link, which can send a tab to a private address that the display would show (mint a view link beside it for the '
          + 'screen); and while display streaming (flags.browser_display_stream, early access) is off for the organization.',
      },
      expires_at: { type: 'string' },
      allowed_origins: { type: 'array', items: { type: 'string' }, description: 'Only on a link limited to origins: the origins as you named them, each written as its origin.' },
      allow_subdomains: { type: 'boolean', description: 'Only on a link limited to origins: whether each origin\'s site and its subdomains are allowed.' },
      origin_rules: { type: 'array', items: { type: 'string' }, description: 'Only on a link limited to origins: what the browser enforces, `https://www.example.com` (that origin) or `https://*.example.com` (the site and every host under it).' },
    },
    required: ['id', 'mode', 'url', 'cdp_url', 'screen_url', 'expires_at'],
  },
  BrowserHandoff: {
    type: 'object',
    description: 'A person has, or had, the browser. While `active`, connections made with the browser\'s CDP URL (the agent\'s) lose what would race the person '
      + '(block input: Input, navigation, tab and dialog commands; block all: everything but what keeps the browser responsive), answered with a CDP error, '
      + 'and their Network and Fetch events lose bodies, cookies and credentials. Live links are not held.',
    properties: {
      id: { type: 'string', description: 'hnd_<ulid>' },
      status: ref('BrowserHandoffStatus'),
      block: ref('BrowserHandoffBlock'),
      instructions: { type: ['string', 'null'] },
      started_at: { type: 'string' },
      expires_at: { type: 'string', description: 'When an active handoff ends by itself, as timeout.' },
      ended_at: { type: ['string', 'null'] },
      note: { type: ['string', 'null'], description: 'What the person or the API said when it ended.' },
    },
    required: ['id', 'status', 'block', 'instructions', 'started_at', 'expires_at', 'ended_at', 'note'],
  },
  // ── Platinum Browsers (/v1/browsers) ──
  Browser: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'brw_<ulid>' },
      name: { type: ['string', 'null'] },
      status: {
        type: 'string', enum: ['starting', 'running', 'unresponsive', 'pausing', 'paused', 'resuming', 'failed', 'deleting', 'deleted'],
        description: 'Derived from the browser sandbox. `deleted` also when the sandbox was deleted through the sandbox API. '
          + '`unresponsive`: the sandbox runs but Chromium does not answer; the browser server restarts by itself. Only a get checks Chromium; a list shows `running`. '
          + '`deleting`: deleted (no list shows it), its sandbox still going; only for an organization with instant release.',
      },
      sandbox_id: { type: ['string', 'null'] },
      headful: { type: 'boolean', description: 'A real Chromium window on a virtual 1920x1080 display, as created with `headful: true`; false for headless Chromium.' },
      max_duration_minutes: { type: ['integer', 'null'], minimum: 1, maximum: 10080, description: 'The longest the browser runs in one go, as created; null = no limit.' },
      on_expire: { type: ['string', 'null'], description: '"pause" or "delete": what happens at expires_at. null without max_duration_minutes.' },
      expires_at: {
        type: ['string', 'null'],
        description: 'When the running browser is paused (or deleted, with on_expire "delete"): the clock\'s start plus max_duration_minutes. '
          + 'The clock starts when the browser is ready, and again at a resume or a CDP client waking a paused browser; a host move, '
          + 'a restart, a crash recovery or a failed pause does not restart it. null while it is not running or has no max_duration_minutes.',
      },
      usage: {
        type: 'object',
        description: 'On a get only: an estimate of what the browser has used and cost since it was created, shaped as BrowserUsage. '
          + 'null when the usage read failed or another region forwarded the request.',
      },
      region: { type: ['string', 'null'] },
      idle_timeout_minutes: { type: 'integer', minimum: 0, description: '0 = never paused for idleness. A CDP session does not count as activity.' },
      web_bot_auth_key_id: { type: ['string', 'null'], description: 'The organization signing key the browser was created with (`web_bot_auth: { key_id }`); null for the platform key or no signing.' },
      web_bot_auth: { type: 'boolean', description: 'Whether the browser signs its requests (Web Bot Auth).' },
      profile_id: { type: ['string', 'null'], description: 'The saved profile the browser was created from; null without one. load-profile does not change it.' },
      persist: { type: 'boolean', description: 'Created with persist: true. Every stop the API makes (pause, delete, the idle timeout, max_duration_minutes) saves the browser into profile_id first, and it holds the profile (exclusive_browser_id) until it is deleted.' },
      last_persist_at: { type: ['string', 'null'], description: 'When the last save at a stop succeeded; null before the first.' },
      last_persist_error: {
        description: 'Why the latest save at a stop failed (the stop happened anyway); null once a save succeeds. code is a save-profile code such as browser_profile_save_failed or not_found.',
        oneOf: [{ type: 'object', properties: { code: { type: 'string' }, message: { type: 'string' }, at: { type: 'string' } }, required: ['code', 'message', 'at'] }, { type: 'null' }],
      },
      captcha: ref('BrowserCaptcha'),
      mode: { type: ['string', 'null'], description: '"auto" for a browser created with mode auto (docs/browsers-auto.md), else null.' },
      auto: {
        type: ['object', 'null'],
        description: 'mode "auto" only: the browser\'s egress now (direct: the datacenter address; residential: the managed exit, proxy then shows it; fixed: the create gave proxy), the exit\'s country, the hosts it reaches directly while on the exit, and the egress changes it made.',
        properties: {
          egress: { type: 'string', enum: ['direct', 'residential', 'fixed'] },
          country: { type: 'string' },
          direct: { type: 'array', items: { type: 'string' } },
          changes: { type: 'integer', minimum: 0 },
        },
      },
      solve_captchas: { type: 'boolean', description: 'Whether the browser clicks Cloudflare Turnstile and challenge checkboxes itself, as created. It never changes.' },
      credential_ids: {
        type: 'array', items: { type: 'string' },
        description: 'The organization\'s login credentials (bcr_…) this browser may sign in with (POST /v1/browsers/{id}/login). Ids only, never a value.',
      },
      last_error: { type: ['string', 'null'] },
      proxy: {
        oneOf: [ref('BrowserProxyView'), { type: 'null' }],
        description: 'The proxy the browser runs behind, or null. Never carries its username or password.',
      },
      created_at: { type: 'string' },
      updated_at: { type: 'string' },
      started_in_ms: {
        type: ['integer', 'null'], minimum: 0,
        description: 'How long the create took, in milliseconds: from the request to the browser taking CDP connections. '
          + 'null while it starts, and for a browser that never became ready.',
      },
      metadata: OwnerMetadata(' `{}` when the create gave none.'),
      record: { type: 'boolean', description: 'Whether the browser records its running periods as video (`record: true` at create): GET /v1/browsers/{id}/recordings.' },
      viewport: {
        type: ['object', 'null'], description: 'The page viewport the create asked for (window.innerWidth x innerHeight); null: the window its fingerprint drew.',
        properties: { width: { type: 'integer' }, height: { type: 'integer' } }, required: ['width', 'height'],
      },
      extensions: {
        type: 'array', items: ref('BrowserAttachedExtension'),
        description: 'The Chrome extensions the browser was created with (`extensions` on create). Left out when it has none.',
      },
    },
    required: ['id', 'name', 'status', 'sandbox_id', 'headful', 'region', 'idle_timeout_minutes', 'web_bot_auth', 'solve_captchas', 'last_error', 'created_at', 'updated_at', 'started_in_ms', 'metadata', 'record', 'viewport'],
  },
  BrowserRecording: {
    type: 'object',
    description: 'One running period of a browser created with `record: true`, as an H.264 MP4: the pixels of the tab the agent was on, as the live view shows them. '
      + 'A pause ends it; so do a handoff with block "all" (nothing is recorded until it ends), its maximum length or size (the next starts at once) and the browser\'s delete.',
    properties: {
      id: { type: 'string', description: 'brec_<ulid>' },
      browser_id: { type: 'string' },
      status: { type: 'string', enum: ['recording', 'ready'], description: 'recording: it is still being recorded (its browser runs); the MP4 holds what is stored so far. ready: it ended.' },
      started_at: { type: 'string', description: 'When its first frame was taken.' },
      ended_at: { type: ['string', 'null'], description: 'When its last frame was taken; null while recording.' },
      end_reason: {
        type: ['string', 'null'], enum: ['paused', 'deleted', 'handoff', 'limit', 'error', null],
        description: 'Why it ended: its browser was paused (by the API, its idle timeout or its maximum run time) or deleted; a handoff with block "all" began; it reached '
          + 'its maximum length or size; or the recorder failed. A recording of a browser paused by its idle timeout or maximum run time can gain its last seconds when the browser next runs. null while recording.',
      },
      duration_ms: { type: 'integer', minimum: 0, description: 'From its first frame to its last (or to the last one stored, while recording). A still screen is one frame shown for as long as it was still.' },
      size_bytes: { type: 'integer', minimum: 0, description: 'The MP4\'s size.' },
      width: { type: ['integer', 'null'], description: 'The video\'s width in pixels: the tab\'s, scaled down to fit 1280x800.' },
      height: { type: ['integer', 'null'] },
      content_type: { type: 'string', enum: ['video/mp4'] },
      expires_at: { type: ['string', 'null'], description: 'When it is erased (its retention after it ended). null while recording.' },
    },
    required: ['id', 'browser_id', 'status', 'started_at', 'ended_at', 'end_reason', 'duration_ms', 'size_bytes', 'width', 'height', 'content_type', 'expires_at'],
  },
  BrowserAttachedExtension: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'bex_… in your extension store.' },
      name: { type: 'string' },
      version: { type: 'string' },
      chrome_id: { type: 'string', description: 'The ID Chromium gives it: chrome-extension://<chrome_id>/.' },
    },
    required: ['id', 'name', 'version', 'chrome_id'],
  },
  BrowserExtension: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'bex_<ulid>.' },
      name: { type: 'string', description: 'The upload\'s `name`, else the manifest\'s (localized from its default locale).' },
      version: { type: 'string' },
      description: { type: ['string', 'null'] },
      chrome_id: {
        type: 'string',
        description: 'The ID Chromium gives it in every browser: its manifest `key`\'s (a CRX\'s key is put into the manifest, so a Chrome Web Store extension keeps its store ID), else one derived from the folder it is loaded from, the same for every browser.',
      },
      permissions: { type: 'array', items: { type: 'string' }, description: 'API permissions it asks for, optional ones included.' },
      host_permissions: { type: 'array', items: { type: 'string' }, description: 'Host patterns it asks for, optional ones and content script matches included.' },
      allowed_permissions: { type: 'array', items: { type: 'string' }, description: 'The dangerous permissions the upload allowed by name (allow_permissions).' },
      restricted_blockers: {
        type: 'array', items: { type: 'string' },
        description: 'Why a browser with cdp_access "restricted" or started from a sealed profile refuses it: each permission it asks for that is not on the allowlist those browsers take, file-reaching host patterns, and content scripts that run in an isolated world (without "world": "MAIN"). Computed from today\'s rules on every read and create. Empty: any browser takes it.',
      },
      size_bytes: { type: 'integer', description: 'The upload\'s size.' },
      unpacked_bytes: { type: 'integer' },
      files: { type: 'integer' },
      sha256: { type: 'string', description: 'SHA-256 of the upload, hex.' },
      created_at: { type: 'string' },
    },
    required: ['id', 'name', 'version', 'description', 'chrome_id', 'permissions', 'host_permissions', 'allowed_permissions', 'restricted_blockers', 'size_bytes', 'unpacked_bytes', 'files', 'sha256', 'created_at'],
  },
  BrowserCaptcha: {
    type: 'object',
    description: 'CAPTCHA solving (docs/browsers-captcha.md): "off", or the mode and the caps in force for this browser.',
    properties: {
      solve: { type: 'string', enum: ['auto', 'manual', 'off'], description: 'auto: the browser solves the CAPTCHAs it meets by itself. manual: only on POST /v1/browsers/{id}/captcha/solve.' },
      max_solves: { type: 'integer', description: 'The most solves this browser may ask for in its life (the create\'s, or the platform default when lower).' },
      max_spend_usd: { type: 'number', description: 'The most this browser may spend on solves, USD.' },
      share_custom_proxy: { type: 'boolean', description: 'Whether a custom proxy\'s address and credentials may go to the solver for IP-bound CAPTCHAs.' },
    },
    required: ['solve'],
  },
  BrowserCaptchaSolve: {
    type: 'object',
    description: 'One CAPTCHA the browser met: passed by waiting (free), solved (billed), or failed (free).',
    properties: {
      id: { type: 'string', description: 'cap_<ulid>' },
      type: { type: 'string', enum: ['recaptcha_v2', 'recaptcha_v3', 'turnstile', 'cloudflare_challenge', 'aws_waf', 'geetest', 'datadome'], description: 'datadome: DataDome\'s "slide right" CAPTCHA, which the browser drags itself (free; never asked of the solver).' },
      host: { type: ['string', 'null'], description: 'The page\'s host (never its path).' },
      mode: { type: 'string', enum: ['auto', 'manual'] },
      status: { type: 'string', enum: ['pending', 'passed', 'solved', 'failed'] },
      method: { type: 'string', enum: ['waited', 'solver'] },
      code: { type: ['string', 'null'], description: 'Why it failed: captcha_limit_reached, solver_unavailable, solver_out_of_balance, captcha_unsolvable, captcha_unsupported, needs_own_exit, solver_timeout, ...' },
      via_exit: { type: 'boolean', description: 'Solved through the browser\'s own proxy (IP-bound types, with captcha.share_custom_proxy; a managed exit is never given to the solver).' },
      price_usd: { type: 'number', description: 'What this solve cost; 0 unless solved.' },
      latency_ms: { type: ['integer', 'null'] },
      created_at: { type: 'string' },
      settled_at: { type: ['string', 'null'] },
    },
    required: ['id', 'type', 'status', 'price_usd', 'created_at'],
  },
  BrowserProxyView: {
    type: 'object',
    properties: {
      type: { type: 'string', enum: ['custom', 'managed'] },
      server: { type: ['string', 'null'], description: 'scheme://host:port of a custom proxy, never with credentials; null for a managed one.' },
      authenticated: { type: 'boolean', description: 'Whether a username was given.' },
      exit_ip: { type: ['string', 'null'], description: 'The exit IP an HTTPS lookup through the proxy saw at start, or the one the CAPTCHA ladder moved a managed browser to (same country and timezone offset); null when the lookup did not answer.' },
      country: { type: ['string', 'null'], description: 'ISO 3166-1 alpha-2 the browser presents as.' },
      timezone: { type: ['string', 'null'], description: 'IANA zone the browser runs in.' },
      locale: { type: ['string', 'null'], description: 'BCP 47 locale the browser runs in (navigator.language, Intl, Accept-Language).' },
      state: { type: ['string', 'null'], description: 'Managed proxy with targeting only: the ISO 3166-2 state asked for, e.g. US-CA.' },
      city: { type: ['string', 'null'], description: 'Managed proxy with targeting only: the city asked for.' },
      asn: { type: ['integer', 'null'], description: 'Managed proxy with targeting only: the autonomous system number asked for.' },
      network: { type: 'string', enum: ['residential', 'mobile'], description: 'Managed proxy with targeting only: the exit pool.' },
      exit_city: { type: ['string', 'null'], description: 'Managed proxy with targeting only: the city an exit-IP lookup placed the exit in; null when it did not say.' },
      strict_target: { type: 'boolean', enum: [true], description: 'Managed proxy with targeting only, and only when asked for: an exit placed outside the state or city fails the create.' },
      exit_region: { type: ['string', 'null'], description: 'Managed proxy with targeting only: the region (state) the lookup placed the exit in.' },
      exit_asn: { type: ['integer', 'null'], description: 'Managed proxy with targeting only: the autonomous system number of the exit\'s network, as the lookup named it; null when it did not say.' },
      exit_in_target: { type: ['boolean', 'null'], description: 'Managed proxy with targeting only: true when the lookup placed the exit in the state, city and ASN asked for, false when it did not, null when it did not say or nothing it checks was asked. An ASN outside fails the create (500 proxy_exit_asn_mismatch); a state or city outside only with strict_target (500 proxy_exit_outside_target).' },
    },
    required: ['type', 'server', 'authenticated', 'exit_ip', 'country', 'timezone', 'locale'],
  },
  BrowserProxy: {
    oneOf: [
      {
        type: 'object', title: 'BrowserCustomProxy', additionalProperties: false,
        properties: {
          type: { type: 'string', enum: ['custom'], description: 'Optional: a body with `server` is a custom proxy.' },
          server: { type: 'string', maxLength: 1024, description: 'http://, https:// or socks5:// host:port. Credentials may ride in it (user:pass@) instead of beside it, not both.' },
          username: { type: 'string', maxLength: 255 },
          password: { type: 'string', maxLength: 255, description: 'Sealed at rest; never returned, logged or echoed in an error.' },
          country: { type: 'string', pattern: '^[A-Za-z]{2}$', description: 'ISO 3166-1 alpha-2 the browser presents as: its timezone and languages. It routes nothing: the exit is wherever your proxy sends traffic. Omitted: the country an exit-IP lookup through the proxy reports.' },
        },
        required: ['server'],
      },
      {
        type: 'object', title: 'BrowserManagedProxy', additionalProperties: false,
        properties: {
          type: { type: 'string', enum: ['managed'] },
          country: { type: 'string', pattern: '^[A-Za-z]{2}$', description: 'Exit country, e.g. US. Omitted: any (or the state\'s country).' },
          state: { type: 'string', maxLength: 16, description: 'ISO 3166-2 state or region, e.g. US-CA (or CA with country US). Its country must be `country`. Sets the browser\'s timezone where the state names one (US, CA, AU).' },
          city: { type: 'string', maxLength: 200, description: 'City name as commonly spelled in English, e.g. "New York". Needs a country or a state. The fingerprint follows the exit the lookup finds.' },
          asn: { oneOf: [{ type: 'integer', minimum: 1, maximum: 4294967295 }, { type: 'string', maxLength: 16 }], description: 'Autonomous system number of the exit\'s network, e.g. 7922 or "AS7922".' },
          network: { type: 'string', enum: ['residential', 'mobile'], description: 'Exit pool: residential (the default) or mobile (exits on mobile carriers).' },
          strict_target: { type: 'boolean', description: 'true: fail the create (500 proxy_exit_outside_target) when the exit lookup places the exit outside the state or city, instead of reporting it. Needs a state or a city.' },
        },
        required: ['type'],
      },
    ],
    description: 'A custom proxy is carried by a forwarder inside the browser VM; a managed one is the sandbox residential proxy '
      + '(network.residential_proxy: billed per GiB, for organizations that have bought credits; 400 residential_proxy_unavailable, '
      + '402 residential_proxy_requires_payment, 503 residential_proxy_budget_exhausted). The timezone and languages follow the proxy `country`, else the exit country; WebRTC never sends UDP around the proxy. '
      + 'A custom proxy that refuses its credentials fails the create with 400 proxy_auth_failed; one that cannot be reached, 500 proxy_unreachable. '
      + 'A managed proxy whose exit answers neither the exit-IP lookup nor a second request fails it with 500 proxy_exit_unreachable, as does one whose exit reaches neither DNS-over-HTTPS resolver. '
      + 'A managed proxy with a country serves only from an exit a lookup places in that country: an exit elsewhere is replaced, '
      + 'up to three exits, then the create fails with 500 proxy_exit_country_mismatch; an exit no lookup can place, asked twice, '
      + 'fails it with 503 proxy_exit_unverified (temporary). Without a country, a failed lookup only leaves exit_ip null. '
      + 'A managed proxy\'s state, city, asn and network "mobile" are targeting, off until the deployment turns on residential.targeting_enabled (or turns it on for the organization): a combination no residential provider of the deployment serves (or any, while it is off) is refused with 400 residential_targeting_unsupported, '
      + 'naming each provider\'s limit; a malformed one with 400 proxy_invalid. An exit in another network than the asn is replaced by another exit (up to three, within the same 10 s), and the create fails with 500 proxy_exit_asn_mismatch when none matches; '
      + 'city and state are checked against the exit lookup best effort (exit_city, exit_region, exit_in_target), and with strict_target an exit outside them is replaced the same way, then fails the create with 500 proxy_exit_outside_target.',
  },
  BrowserCdpUrl: {
    type: 'object',
    properties: {
      cdp_url: { type: 'string', description: 'wss://… with ?t=<token>. Pass to Playwright `chromium.connectOverCDP(cdp_url)`. Connecting to a paused browser resumes it.' },
      cdp_url_direct: { type: 'string', description: 'Only with direct routing (off by default, per organization): the same URL and token on the host that runs the browser, one network hop shorter per CDP round trip. Refused while a person has control (a handoff) or once the grant is off; cdp_url always works.' },
      expires_at: { type: 'string' },
    },
    required: ['cdp_url', 'expires_at'],
  },
  BrowserWithCdpUrl: {
    allOf: [ref('Browser'), {
      type: 'object',
      properties: {
        cdp_url: { type: 'string' }, cdp_url_expires_at: { type: 'string' },
        cdp_url_direct: { type: 'string', description: 'Only with direct routing: cdp_url on the browser\'s own host (see BrowserCdpUrl).' },
        cdp_access: { type: 'string', enum: ['full', 'restricted'], description: 'On the create\'s answer: what a holder of a CDP URL may do, as created. It never changes.' },
        console_events: { type: 'boolean', description: 'On the create\'s answer: whether CDP clients get the page\'s console calls and uncaught errors, as created. It never changes.' },
        block_ads: { type: 'boolean', description: 'On the create\'s answer: whether the browser blocks the built-in ad and tracker hosts, as created. It never changes.' },
      },
      required: ['cdp_url', 'cdp_url_expires_at'],
    }],
  },
  BrowserProfile: {
    type: 'object',
    description: 'A saved profile: a browser\'s cookies and localStorage (format state), or its whole Chromium profile directory (format full), under a name. Reads show counts, origins and sizes, never values.',
    properties: {
      id: { type: 'string', description: 'bpf_<ulid>' },
      name: { type: 'string' },
      format: {
        type: 'string', enum: ['state', 'full'],
        description: 'state: a Playwright storageState (cookies and localStorage). full: the whole Chromium user-data-dir (IndexedDB, service workers, saved passwords and the rest), kept as sealed tar.zst versions. cookie_count, origins and state_bytes are 0 on a full profile; archive describes it.',
      },
      archive: { anyOf: [ref('BrowserProfileArchive'), { type: 'null' }], description: 'A full profile\'s current version; null for a state profile or before the first save.' },
      chromium_restarted: { type: 'boolean', description: 'Only in the answer to save-profile and load-profile: true when Chromium was closed and started again (a full save, and every load), so open tabs closed and CDP connections dropped.' },
      cookie_count: { type: 'integer' },
      origins: { type: 'array', items: { type: 'string' }, description: 'Origins whose localStorage the profile holds.' },
      state_bytes: { type: 'integer', description: 'Size of the stored state JSON.' },
      saved_at: { type: ['string', 'null'], description: 'Last save or upload; null until the first.' },
      created_at: { type: 'string' },
      updated_at: { type: 'string' },
      exportable: {
        type: 'boolean',
        description: 'false: a sealed profile. It loads into browsers and takes saves and uploads, but GET /v1/browsers/profiles/{id}/state '
          + 'answers 403 profile_sealed to every key, an admin key included. A sealed profile stays sealed. Its state goes only into a browser '
          + 'with cdp_access "restricted": a create from it is restricted when cdp_access is left out (400 sealed_profile_requires_restricted_cdp for "full").',
      },
      metadata: OwnerMetadata(' `{}` when none was given.'),
      external_id: {
        type: ['string', 'null'],
        description: 'Your own id for the profile (for example your user\'s account id), unique in the organization; null when none was given. '
          + 'GET /v1/browsers/profiles?external_id= finds it.',
      },
      exclusive_browser_id: { type: ['string', 'null'], description: 'The browser that holds this profile (created with persist: true or exclusive: true) until it is deleted; null when none. Only it saves into the profile; DELETE /v1/browsers/profiles/{id}/lease takes the profile back.' },
      created: { type: 'boolean', description: 'Only on a create that named an external_id: true when this create made the profile, false when it already existed.' },
      fingerprint: {
        oneOf: [ref('BrowserProfileMachine'), { type: 'null' }],
        description: 'The machine the profile is pinned to: the first browser saved into it sets it, and every browser started from it presents '
          + 'that platform (and the same screen, hardware and GPU) unless its create names another fingerprint.platform. null until a browser '
          + 'saves into it; until then a create draws the default platform (GET /v1/browsers/limits default_platform). Profiles saved before '
          + 'pinning existed are pinned to linux.',
      },
    },
    required: ['id', 'name', 'format', 'cookie_count', 'origins', 'state_bytes', 'archive', 'saved_at', 'created_at', 'updated_at', 'exportable', 'metadata', 'fingerprint', 'external_id', 'exclusive_browser_id'],
  },
  BrowserProfileCostBreakdown: {
    type: 'object',
    description: 'The network part of the estimate, in US dollars at the list per-GiB prices.',
    properties: { egress: { type: 'number' }, residential: { type: 'number' } },
    required: ['egress', 'residential'],
  },
  BrowserProfileUsage: {
    type: 'object',
    description: 'What the browsers started from a saved profile sent: this region\'s browsers, deleted ones included, over the hourly rows the meter keeps (30 days after they settle). '
      + 'Network only; a browser\'s compute is in GET /v1/browsers/{id} usage. An estimate, like a browser\'s: the newest minute or two is not in it.',
    properties: {
      profile_id: { type: 'string' },
      estimate: { type: 'boolean', description: 'Always true: these numbers are an estimate, not the bill.' },
      browsers: { type: 'integer', description: 'This region\'s browsers started from the profile, deleted ones included.' },
      egress_bytes: { type: 'integer', description: 'Bytes those browsers sent out, the residential proxy\'s included.' },
      residential_bytes: { type: 'integer', description: 'Bytes through the residential (managed) proxy, both directions: the profile\'s exit. Billed on top of egress.' },
      estimated_cost_usd: { type: 'number', description: 'The sum of breakdown_usd.' },
      breakdown_usd: ref('BrowserProfileCostBreakdown'),
    },
    required: ['profile_id', 'estimate', 'browsers', 'egress_bytes', 'residential_bytes', 'estimated_cost_usd', 'breakdown_usd'],
  },
  BrowserProfileArchive: {
    type: 'object',
    description: 'One kept version of a full profile.',
    properties: {
      version: { type: 'integer', minimum: 1 },
      bytes: { type: 'integer', description: 'The tar.zst, as GET /v1/browsers/profiles/{id}/archive returns it.' },
      unpacked_bytes: { type: 'integer', description: 'The tar stream it decompresses to.' },
      files: { type: 'integer' },
      chromium_version: { type: 'string', description: 'The Chromium that wrote it, from its Last Version file. It never loads into an older one (409 profile_chromium_newer).' },
      sha256: { type: 'string', description: 'Of the tar.zst.' },
      source: { type: 'string', enum: ['capture', 'upload'] },
      browser_id: { type: ['string', 'null'], description: 'The browser a capture came from.' },
      saved_at: { type: 'string', format: 'date-time' },
    },
    required: ['version', 'bytes', 'unpacked_bytes', 'files', 'chromium_version', 'sha256', 'source', 'browser_id', 'saved_at'],
  },
  BrowserFile: {
    type: 'object',
    description: 'One file of a browser: a page\'s download, or an upload. Names are one path part: no slash, no leading dot, no control character, at most 255 bytes.',
    properties: {
      name: { type: 'string', maxLength: 255 },
      size: { type: 'integer', description: 'Bytes.' },
      mime: { type: 'string', description: 'The type the name\'s extension says; application/octet-stream when none.' },
      created_at: { type: 'string', format: 'date-time' },
      sha256: { type: 'string', pattern: '^[0-9a-f]{64}$', description: 'Of the bytes, hex.' },
    },
    required: ['name', 'size', 'mime', 'created_at', 'sha256'],
  },
  BrowserUpload: {
    allOf: [ref('BrowserFile'), {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Where the file is in the browser: give it to DOM.setFileInputFiles (Puppeteer: elementHandle.uploadFile(path)). '
            + 'A restricted browser\'s clients may name these files, and only these, in a file input.',
        },
      },
      required: ['path'],
    }],
  },
  BrowserDownloads: {
    type: 'object',
    description: 'What the browser\'s pages downloaded, newest first. Kept on the browser\'s disk through pause and resume, until deleted. '
      + 'Needs browsers:write (a site picks the names). A browser started from a sealed profile with full CDP answers 403 profile_sealed.',
    properties: {
      downloads: { type: 'array', items: ref('BrowserFile') },
      running: {
        type: 'array',
        description: 'Downloads still running. They count toward the caps; one without progress for 3 minutes is cancelled. DELETE of its name cancels it.',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string' }, received_bytes: { type: 'integer' }, total_bytes: { type: 'integer', description: '0 when the site gave no length.' },
            started_at: { type: ['string', 'null'], format: 'date-time' },
          },
          required: ['name', 'received_bytes', 'total_bytes', 'started_at'],
        },
      },
      total_bytes: { type: 'integer' },
      max_file_bytes: { type: 'integer', description: 'A download over it is cancelled and not kept.' },
      max_total_bytes: { type: 'integer', description: 'A download that would take the total over it, running ones counted, is cancelled and not kept.' },
      max_files: { type: 'integer', description: 'Files kept in all; one more is cancelled and not kept.' },
      truncated: { type: 'boolean', description: 'More than 1000 files: the newest 1000 are listed.' },
    },
    required: ['downloads', 'running', 'total_bytes', 'max_file_bytes', 'max_total_bytes', 'max_files', 'truncated'],
  },
  BrowserUploads: {
    type: 'object',
    description: 'The files put into the browser for its pages to upload, newest first.',
    properties: {
      uploads: { type: 'array', items: ref('BrowserUpload') },
      total_bytes: { type: 'integer' },
      max_file_bytes: { type: 'integer' },
      max_total_bytes: { type: 'integer' },
      truncated: { type: 'boolean' },
    },
    required: ['uploads', 'total_bytes', 'max_file_bytes', 'max_total_bytes', 'truncated'],
  },
  BrowserPlatform: {
    type: 'string', enum: ['linux', 'windows', 'mac'],
    description: 'The operating system a browser\'s fingerprint presents: its user agent, client hints, screen, GPU and voices agree with it.',
  },
  BrowserProfileMachine: {
    type: 'object',
    description: 'The machine a saved profile is pinned to. Reads show its platform; the rest of the machine (screen, hardware, GPU) follows from it and the profile.',
    properties: { platform: ref('BrowserPlatform') },
    required: ['platform'],
  },
  BrowserStorageState: {
    type: 'object',
    description: 'Playwright\'s storageState JSON: what `context.storageState()` writes and `newContext({ storageState })` reads. Cookies and localStorage only.',
    properties: {
      cookies: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string' }, value: { type: 'string' }, domain: { type: 'string' }, path: { type: 'string' },
            expires: { type: 'number', description: 'Unix seconds; -1 = a session cookie.' },
            httpOnly: { type: 'boolean' }, secure: { type: 'boolean' },
            sameSite: { type: 'string', enum: ['Strict', 'Lax', 'None'] },
          },
          required: ['name', 'value', 'domain'],
        },
      },
      origins: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            origin: { type: 'string', description: 'e.g. https://example.com' },
            localStorage: {
              type: 'array',
              items: { type: 'object', properties: { name: { type: 'string' }, value: { type: 'string' } }, required: ['name', 'value'] },
            },
          },
          required: ['origin', 'localStorage'],
        },
      },
    },
  },
  // Named, so each generated client names them once (an inline enum renumbers every later StatusN in the Python models).
  BrowserSigningKeyJwk: {
    type: 'object', description: 'A public key as a JWK, as the key directory lists it.',
    properties: {
      kty: { type: 'string', enum: ['OKP'] }, crv: { type: 'string', enum: ['Ed25519'] },
      x: { type: 'string', description: 'base64url public key.' }, kid: { type: 'string', description: 'Its thumbprint.' },
    },
    required: ['kty', 'crv', 'x', 'kid'],
  },
  BrowserSigningKeySource: { type: 'string', enum: ['generated', 'uploaded'] },
  BrowserSigningKeyStatus: {
    type: 'string', enum: ['active', 'retiring', 'retired'],
    description: '`retiring`: rotated, still published and signing until retires_at. `retired`: neither.',
  },
  BrowserSigningKey: {
    type: 'object',
    description: 'An organization\'s own Web Bot Auth signing key: an Ed25519 pair its browsers sign with instead of the platform\'s key. '
      + 'Reads show the public key only; the private key is stored sealed and never returned.',
    properties: {
      id: { type: 'string', description: 'The key\'s JWK SHA-256 thumbprint (RFC 7638): the `keyid` sites see, and the `key_id` a browser create takes.' },
      name: { type: ['string', 'null'] },
      public_key: ref('BrowserSigningKeyJwk'),
      source: ref('BrowserSigningKeySource'),
      signature_agent: {
        type: 'string',
        description: 'The Signature-Agent its signatures carry: Platinum\'s directory for the organization, or the directory URL given at create.',
      },
      directory_url: {
        type: 'string',
        description: 'Where Platinum serves this key\'s signed directory. For a key with your own signature_agent it ends in ?authority=<your host>: '
          + 'proxy your /.well-known/http-message-signatures-directory to it.',
      },
      status: ref('BrowserSigningKeyStatus'),
      replaces: { type: ['string', 'null'], description: 'The key this one rotated.' },
      replaced_by: { type: ['string', 'null'], description: 'The key that rotated this one.' },
      retires_at: { type: ['string', 'null'], format: 'date-time' },
      created_at: { type: 'string', format: 'date-time' },
    },
    required: ['id', 'name', 'public_key', 'source', 'signature_agent', 'directory_url', 'status', 'replaces', 'replaced_by', 'retires_at', 'created_at'],
  },
  BrowserCredential: {
    type: 'object',
    description: 'A login your browsers sign in with: a username, a password and an optional TOTP secret, for exact https origins. '
      + 'Reads never show the username, the password or the secret: they are write-only, stored sealed, and typed only by the browser\'s own login step, '
      + 'in a tab no CDP client can see (POST /v1/browsers/{id}/login). Managing them needs secrets:read or secrets:write (and secrets:use to change '
      + 'origins or login_url); attaching and signing in need browsers:write. Deleting one detaches it from every browser. '
      + 'Enabled per organization: without the grant every route answers 404 credentials_not_enabled.',
    properties: {
      id: { type: 'string', description: 'bcr_<ulid>' },
      name: { type: 'string', description: 'Unique in the organization; credentials are named by it or by id.' },
      origins: { type: 'array', items: { type: 'string' }, description: 'The exact https origins (scheme, host, port) the password may be typed on, canonical and sorted.' },
      login_url: { type: ['string', 'null'], description: 'Where a login starts when the call names no url; on one of the origins.' },
      has_totp: { type: 'boolean', description: 'Whether it holds a TOTP secret, so a login answers a code step by itself.' },
      last_used_at: { type: ['string', 'null'], format: 'date-time' },
      last_outcome: { type: ['string', 'null'], description: 'The last login\'s status (BrowserLogin.status), or error:<code>.' },
      created_at: { type: 'string', format: 'date-time' },
      updated_at: { type: 'string', format: 'date-time' },
    },
    required: ['id', 'name', 'origins', 'login_url', 'has_totp', 'last_used_at', 'last_outcome', 'created_at', 'updated_at'],
  },
  BrowserCredentialTotp: {
    description: 'A TOTP secret: base32 (as a site shows it beside its QR code), an otpauth://totp/ URI, or an object. SHA1, SHA256 or SHA512; 6-8 digits; a 15-120 s period. '
      + 'Never returned; the browser is sent only the codes of the 30-second windows around a login.',
    oneOf: [
      { type: 'string', maxLength: 2048 },
      {
        type: 'object', additionalProperties: false,
        properties: {
          secret: { type: 'string', maxLength: 512 }, digits: { type: 'integer', default: 6 }, period: { type: 'integer', default: 30 },
          algorithm: { type: 'string', enum: ['SHA1', 'SHA256', 'SHA512'], default: 'SHA1' },
        },
        required: ['secret'],
      },
    ],
  },
  BrowserLoginStatus: {
    type: 'string', enum: ['logged_in', 'no_login_form', 'login_failed', 'needs_code', 'other_origin', 'insecure', 'unexpected_form', 'cross_origin_form'],
    description: 'logged_in: typed, and no login form is left (the session\'s cookies are now the browser\'s). no_login_form: nothing to type (already signed in, '
      + 'or the page needs a click to show its form). login_failed: the site showed the same form again after a submit (never retried). needs_code: a code is asked '
      + 'for and the credential has no TOTP secret (hand off to a person, POST /v1/browsers/{id}/handoff). other_origin: the page is on an origin the credential '
      + 'does not name, before or after a step (never a success; no session is copied); nothing was typed there. insecure: the page, or any response in it, is not secure https; nothing more was typed. '
      + 'unexpected_form: a form out of order (a second password form, a code with no password before it); nothing more was typed. '
      + 'cross_origin_form: the form would post to another origin or into another window; nothing was typed into it.',
  },
  BrowserLogin: {
    type: 'object',
    properties: {
      status: ref('BrowserLoginStatus'),
      credential_id: { type: 'string' },
      credential: { type: 'string', description: 'The credential\'s name.' },
      origin: { type: ['string', 'null'], description: 'The origin the login tab ended on.' },
      typed: {
        type: 'object', description: 'What was typed (never the values).',
        properties: { username: { type: 'boolean' }, password: { type: 'boolean' }, totp: { type: 'boolean' } },
        required: ['username', 'password', 'totp'],
      },
      steps: { type: 'integer', description: 'Forms submitted (a username page, a password page and a code page are three).' },
      cookies: { type: 'integer', description: 'Cookies copied into the browser\'s own context on logged_in.' },
      duration_ms: { type: 'integer' },
    },
    required: ['status', 'credential_id', 'credential', 'origin', 'typed', 'steps', 'cookies', 'duration_ms'],
  },
  // ── Inference (OpenAI-compatible, /v1/inference) ──
  InferenceModel: {
    type: 'object',
    description: 'A model Inference serves. One fixed price per model at all hours; zero data retention.',
    properties: {
      id: { type: 'string', description: 'Pass as `model` in chat completions.' },
      object: { type: 'string', enum: ['model'] },
      owned_by: { type: 'string', enum: ['platinum'] },
      name: { type: 'string' },
      context_length: { type: 'integer', description: 'Maximum prompt + output tokens.' },
      max_output_tokens: { type: 'integer' },
      modalities: {
        type: 'object',
        properties: { input: { type: 'array', items: { type: 'string', enum: ['text', 'image'] } }, output: { type: 'array', items: { type: 'string' } } },
      },
      capabilities: { type: 'object', properties: { tools: { type: 'boolean' }, reasoning: { type: 'boolean' } } },
      reasoning_efforts: { type: 'array', items: { type: 'string' }, description: 'Accepted `reasoning_effort` values, in order. Empty: no effort control.' },
      zdr: { type: 'boolean', description: 'Zero data retention: prompts and outputs are never stored or used for training.' },
      data_collection: { type: 'string', enum: ['deny'] },
      pricing: {
        type: 'object',
        description: 'USD per 1M tokens.',
        properties: { input: { type: 'number' }, cached_input: { type: 'number' }, output: { type: 'number' } },
        required: ['input', 'cached_input', 'output'],
      },
    },
    required: ['id', 'object', 'owned_by', 'pricing'],
  },
  ChatRole: { type: 'string', enum: ['system', 'user', 'assistant', 'tool'] },
  ChatMessage: {
    type: 'object',
    properties: {
      role: ref('ChatRole'),
      content: {
        description: 'A string, or an array of content parts (`{type: "text", text}` and `{type: "image_url", image_url: {url}}` on vision models).',
        oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'object', additionalProperties: true } }, { type: 'null' }],
      },
      tool_calls: { type: 'array', items: { type: 'object', additionalProperties: true } },
      tool_call_id: { type: 'string' },
      name: { type: 'string' },
    },
    required: ['role'],
  },
  ChatCompletionRequest: {
    type: 'object',
    description: 'The OpenAI chat completions request. Fields not listed are passed through to the model.',
    properties: {
      model: { type: 'string', description: 'A model id from GET /v1/inference/models.' },
      messages: { type: 'array', items: ref('ChatMessage') },
      stream: { type: 'boolean', description: 'Server-sent events, ending with `data: [DONE]`.' },
      stream_options: { type: 'object', properties: { include_usage: { type: 'boolean', description: 'Send a final chunk with `usage` (including `cost`).' } } },
      max_tokens: { type: 'integer' },
      temperature: { type: 'number' },
      top_p: { type: 'number' },
      stop: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
      tools: { type: 'array', items: { type: 'object', additionalProperties: true } },
      tool_choice: { oneOf: [{ type: 'string' }, { type: 'object', additionalProperties: true }] },
      response_format: { type: 'object', additionalProperties: true },
      reasoning_effort: { type: 'string', description: "One of the model's `reasoning_efforts`." },
    },
    required: ['model', 'messages'],
  },
  InferenceUsageCounts: {
    type: 'object',
    properties: {
      prompt_tokens: { type: 'integer' },
      completion_tokens: { type: 'integer' },
      total_tokens: { type: 'integer' },
      prompt_tokens_details: { type: 'object', properties: { cached_tokens: { type: 'integer' } } },
      completion_tokens_details: { type: 'object', properties: { reasoning_tokens: { type: 'integer' } } },
      cost: { type: 'number', description: 'What this request costs, in USD, at the listed price.' },
    },
  },
  ChatCompletion: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      object: { type: 'string', enum: ['chat.completion'] },
      created: { type: 'integer' },
      model: { type: 'string' },
      choices: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            index: { type: 'integer' },
            message: { type: 'object', properties: { role: { type: 'string' }, content: { type: ['string', 'null'] }, reasoning_content: { type: ['string', 'null'] }, tool_calls: { type: 'array', items: { type: 'object', additionalProperties: true } } } },
            finish_reason: { type: ['string', 'null'] },
          },
        },
      },
      usage: ref('InferenceUsageCounts'),
    },
    required: ['id', 'object', 'model', 'choices'],
  },
  InferenceUsageTotals: {
    type: 'object',
    properties: {
      requests: { type: 'integer' }, input_tokens: { type: 'number' }, cached_input_tokens: { type: 'number' },
      output_tokens: { type: 'number' }, cost_usd: { type: 'number' },
    },
    required: ['requests', 'input_tokens', 'cached_input_tokens', 'output_tokens', 'cost_usd'],
  },
  InferenceUsage: {
    type: 'object',
    properties: {
      hours: { type: 'integer' }, days: { type: 'integer' },
      bucket: { type: 'string', enum: ['hour', 'day'], description: 'Hourly up to 48 h, daily beyond.' },
      totals: ref('InferenceUsageTotals'),
      models: { type: 'array', items: { allOf: [ref('InferenceUsageTotals'), { type: 'object', properties: { model: { type: 'string' } }, required: ['model'] }] } },
      series: { type: 'array', items: { allOf: [ref('InferenceUsageTotals'), { type: 'object', properties: { start: { type: 'string', format: 'date-time' } }, required: ['start'] }] } },
    },
    required: ['hours', 'bucket', 'totals', 'models', 'series'],
  },
  InferenceError: {
    type: 'object',
    description: 'OpenAI error shape.',
    properties: {
      error: {
        type: 'object',
        properties: { message: { type: 'string' }, type: { type: 'string' }, code: { oneOf: [{ type: 'integer' }, { type: 'string' }] } },
        required: ['message'],
      },
    },
    required: ['error'],
  },
  // ── Browser lifecycle events (/v1/browsers/events, browsers/events.ts) ──
  BrowserEventType: {
    type: 'string', enum: ['browser.created', 'browser.ready', 'browser.failed', 'browser.paused', 'browser.resumed', 'browser.deleted'],
    description: 'Also the webhook event name (x-pt-event).',
  },
  BrowserEvent: {
    type: 'object',
    description: 'One browser lifecycle event. A browser.* webhook delivery carries the same object as its `data`.',
    properties: {
      id: { type: 'string', description: 'bev_… The same id in the list and in the webhook delivery: dedupe on it.' },
      type: ref('BrowserEventType'),
      browser_id: { type: 'string' },
      org_id: { type: 'string' },
      status: { type: 'string', description: 'The browser status when the event was recorded (a Browser `status` value).' },
      sandbox_id: { type: ['string', 'null'] },
      region: { type: ['string', 'null'] },
      seq: { type: 'integer', minimum: 1, description: '1, 2, 3… per browser, in the order its events were recorded. Deliveries can arrive out of order: sort by seq. A gap means a missed event: read the list.' },
      occurred_at: { type: 'string', format: 'date-time' },
      reason: { type: 'string', description: 'Why the browser failed. browser.failed only.' },
    },
    required: ['id', 'type', 'browser_id', 'org_id', 'status', 'sandbox_id', 'region', 'seq', 'occurred_at'],
  },
  BrowserEventPage: {
    type: 'object',
    description: 'Oldest first. Pass next_cursor back as cursor for the next page; null when nothing more is stored.',
    properties: {
      rows: { type: 'array', items: ref('BrowserEvent') },
      has_more: { type: 'boolean' },
      next_cursor: { type: ['string', 'null'] },
      retention_days: { type: 'integer', description: 'Events older than this are not returned.' },
    },
    required: ['rows', 'has_more', 'next_cursor', 'retention_days'],
  },
  // ── Billing (/v1/billing) ──
  StoredResourceKind: { type: 'string', enum: ['volume', 'volume_snapshot', 'scratch', 'worker_storage'], description: 'What the volume meter bills.' },
  MountImagePinCommit: {
    type: 'object',
    properties: {
      commit_id: { type: 'string' }, sub_paths: { type: 'array', items: { type: 'string' } },
      last_used_at: { type: 'string', format: 'date-time' }, pinned_until: { type: 'string', format: 'date-time' },
      logical_bytes: { type: 'integer' }, beyond_retention: { type: 'boolean', description: 'True when the volume\'s retention alone would have expired this commit (its own retention setting, else the default policy). Always false on a volume whose retention is never_expire.' },
    },
    required: ['commit_id', 'sub_paths', 'last_used_at', 'pinned_until', 'logical_bytes', 'beyond_retention'],
  },
  BillingEventResource: {
    type: 'object',
    description: 'The stored resource a `volume.storage` event bills: one volume, scratch disk or Worker storage folder over one span inside one UTC day.',
    properties: {
      kind: ref('StoredResourceKind'),
      id: { type: 'string', description: 'The volume id; the sandbox id for a scratch disk; `<org>/<worker>` for Worker storage.' },
      name: { type: ['string', 'null'], description: 'The volume or Worker name when the event was written.' },
      region: { type: ['string', 'null'], description: 'The region whose meter settled the event.' },
      bytes: { type: 'integer', description: 'The billed bytes over the span: compressed unique bytes for a volume, allocated bytes for a scratch disk, listed bytes for Worker storage.' },
      started_at: { type: 'string', format: 'date-time' },
      ended_at: { type: 'string', format: 'date-time' },
      debited_micros: { type: 'integer', description: 'The part of amount_micros taken from the balance. 0 while the org is not enforced.' },
    },
    required: ['kind', 'id', 'name', 'region', 'bytes', 'started_at', 'ended_at', 'debited_micros'],
  },
  BillingEvent: {
    type: 'object',
    description: 'One settled charge. Immutable: use `id` as the idempotency key.',
    properties: {
      id: { type: 'string' },
      cursor: { type: 'string', description: 'Pass back as `?cursor=` to read the events after this one.' },
      sandbox_id: { type: ['string', 'null'] },
      event_type: { type: 'string', description: 'The meter, e.g. `sandbox.uptime`, `sandbox.egress`, `template.build`, `volume.storage`.' },
      size_class: { type: ['string', 'null'], description: 'The priced unit (`cpu`, `ram_gib`, `gpu`, `storage`, ...). For `volume.storage`, the resource kind.' },
      quantity: { type: 'number', description: 'Units of size_class. GiB-hours for `volume.storage`.' },
      unit_price_micros: { type: 'number', description: 'µ$ per unit (per GiB-hour for `volume.storage`).' },
      amount_micros: { type: 'integer', description: 'The metered charge in µ$.' },
      ts: { type: 'string', format: 'date-time', description: 'When the charge settled.' },
      resource: { oneOf: [ref('BillingEventResource'), { type: 'null' }], description: 'Set on `volume.storage` events; null on the others.' },
      browser: {
        oneOf: [{
          type: 'object',
          properties: {
            id: { type: 'string' }, metadata: { type: 'object', additionalProperties: { type: 'string' } },
            profile_id: { type: ['string', 'null'], description: 'The saved profile (bpf_…) the browser started from; null when none.' },
          },
          required: ['id', 'metadata', 'profile_id'],
        }, { type: 'null' }],
        description: 'Only with include=browser: the browser whose sandbox the charge is for, with its owner tags and saved profile; null for any other sandbox.',
      },
      app: {
        oneOf: [{
          type: 'object',
          properties: {
            id: { type: 'string' }, slug: { type: 'string' },
            pull_request: { type: 'integer', description: 'Only when the VM ran a preview of the app: the number of the pull request it was for.' },
          },
          required: ['id', 'slug'],
        }, { type: 'null' }],
        description: 'Only with include=app: the app whose VM the charge is for, deleted apps included; null for any other sandbox, a build and a volume. A deleted VM still names its app for 30 days.',
      },
    },
    required: ['id', 'cursor', 'sandbox_id', 'event_type', 'size_class', 'quantity', 'unit_price_micros', 'amount_micros', 'ts', 'resource'],
  },
  BillingEventPage: {
    type: 'object',
    properties: {
      events: { type: 'array', items: ref('BillingEvent') },
      next_cursor: { type: ['string', 'null'], description: 'null when every available event has been read. Events appear 2 minutes after they settle.' },
    },
    required: ['events', 'next_cursor'],
  },
  MountImagePins: {
    type: 'object',
    description: "What a volume's derived sub_path images keep retained and billed. Each image pins its source commit for 7 days after its last use.",
    properties: {
      mount_images: { type: 'integer' },
      mount_image_bytes: { type: 'integer', description: 'The stored size of the images themselves.' },
      retained_commits: { type: 'integer', description: 'Commits retention would have expired, kept only by an image.' },
      retained_logical_bytes: { type: 'integer', description: 'Logical size of those commits: an upper bound on the bytes they keep billed.' },
      pinned_until: { type: ['string', 'null'], format: 'date-time' },
      commits: { type: 'array', items: ref('MountImagePinCommit') },
    },
    required: ['mount_images', 'mount_image_bytes', 'retained_commits', 'retained_logical_bytes', 'pinned_until', 'commits'],
  },
  VolumeUsageKindTotal: {
    type: 'object',
    properties: { resource_kind: { type: 'string' }, gib_hours: { type: 'number' }, metered_micros: { type: 'integer' }, debited_micros: { type: 'integer' } },
    required: ['resource_kind', 'gib_hours', 'metered_micros', 'debited_micros'],
  },
  VolumeUsageResource: {
    type: 'object',
    properties: {
      resource_kind: ref('StoredResourceKind'),
      resource_id: { type: 'string' }, gib_hours: { type: 'number' },
      metered_micros: { type: 'integer', description: 'What the meter computed, whether or not anyone was charged.' },
      debited_micros: { type: 'integer', description: 'What was charged. 0 while the org is not enforced.' },
      uniform: { type: 'boolean', description: 'False when a day was not one run at one size and one price.' }, days: { type: 'integer' },
      mount_image_pins: { oneOf: [ref('MountImagePins'), { type: 'null' }], description: 'Volumes only. null when no mount image was used in 7 days.' },
    },
    required: ['resource_kind', 'resource_id', 'gib_hours', 'metered_micros', 'debited_micros', 'uniform', 'days'],
  },
  VolumeUsage: {
    type: 'object',
    description: 'Stored-resource metering (volumes, scratch disks, Worker storage) per UTC day receipts. Metered and debited are separate numbers.',
    properties: {
      from_day: { type: ['string', 'null'] }, to_day: { type: ['string', 'null'] },
      total_gib_hours: { type: 'number' },
      total_metered_micros: { type: 'integer' },
      total_debited_micros: { type: 'integer', description: 'Taken from the balance.' },
      total_pending_micros: { type: 'integer', description: 'Charged on the receipts, not yet taken from the balance.' },
      by_kind: { type: 'array', items: ref('VolumeUsageKindTotal') },
      resources: { type: 'array', items: ref('VolumeUsageResource') },
    },
    required: ['from_day', 'to_day', 'total_gib_hours', 'total_metered_micros', 'total_debited_micros', 'total_pending_micros', 'by_kind', 'resources'],
  },
  Worker: {
    type: 'object',
    description: "A Worker: a folder under the org's storage prefix that cells created with `worker: <name>` boot from.",
    properties: {
      name: { type: 'string' },
      script_name: { type: ['string', 'null'], description: 'The wrangler `name` of the active version; null before the first activation.' },
      version: { type: ['string', 'null'], description: 'Active version (16 hex, content-addressed); null before the first activation.' },
      prefix: { type: ['string', 'null'] },
      cells: { description: 'Cells serving this worker: a count on the list, rows on GET /v1/workers/{name}.' },
    },
    required: ['name'],
  },
  WorkerVersion: {
    type: 'object',
    properties: {
      name: { type: 'string' }, script_name: { type: 'string' },
      version: { type: 'string', description: 'First 16 hex of sha256(bundle) — celld\'s own version id; the same bundle is the same version.' },
      prefix: { type: 'string' }, bytes: { type: 'integer' },
    },
    required: ['name', 'script_name', 'version', 'prefix', 'bytes'],
  },
  WorkerActivation: {
    type: 'object',
    properties: {
      name: { type: 'string' }, script_name: { type: 'string' }, version: { type: 'string' },
      cells: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, state: { type: 'string' } } } },
      restart_required: { type: 'boolean', description: 'Always false on celld 0.6: running cells adopt the new pointer in place within 30 s (CELLD_DEPLOY_POLL_S) — in-flight requests finish on the old version.' },
    },
    required: ['name', 'script_name', 'version', 'cells', 'restart_required'],
  },
  WorkerStorageCredentials: {
    type: 'object',
    description: 'An S3 credential for one worker\'s folder, for stock celld tooling: `celld deploy . --bucket <bucket> --endpoint <endpoint> --region <region>` with AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY set. Also `celld r2 …`, `celld cell list`, `celld cell gc --dry-run`.',
    properties: {
      worker: { type: 'string' },
      access_key_id: { type: 'string' }, secret_access_key: { type: 'string' },
      region: { type: 'string' }, endpoint: { type: 'string' },
      bucket: { type: 'string', description: 's3://<worker> — the worker is the bucket.' },
      expires_at: { type: 'string', format: 'date-time', description: 'Stateless and short-lived; it also dies with the API key that minted it.' },
    },
    required: ['worker', 'access_key_id', 'secret_access_key', 'region', 'endpoint', 'bucket', 'expires_at'],
  },
  ExposedPort: {
    type: 'object',
    properties: {
      port: { type: 'integer' }, url: { type: 'string', description: 'http: the preview URL. tcp: `tcp://<host>:<public_port>`.' },
      token: { type: 'string' }, public: { type: 'boolean' },
      protocol: { type: 'string', enum: ['http', 'tcp'] },
      host: { type: 'string', description: 'tcp only: the hostname to connect to.' },
      public_port: { type: 'integer', description: 'tcp only: the port to connect to. Stable across re-exposes of the same port.' },
      proxy_protocol: { type: 'boolean', description: 'tcp only: the guest receives a PROXY v1 line with the client address.' },
      direct: { type: 'boolean', description: 'tcp only: the port is also open on the host that runs the sandbox.' },
      direct_host: { type: 'string', description: 'tcp + direct only: the host address, present once the sandbox is placed. It changes if the sandbox moves to another host; `host` stays stable.' },
      direct_url: { type: 'string', description: 'tcp + direct only: `tcp://<direct_host>:<public_port>` — one hop to the host, no control plane in the path.' },
      url_direct: { type: 'string', description: 'http, private, only with direct routing (off by default, per organization): the same URL and token on the host that runs the sandbox. `url` always works.' },
    },
    required: ['port', 'url', 'public'],
  },
  ExecResult: {
    type: 'object',
    properties: {
      stdout: { type: 'string' }, stderr: { type: 'string' },
      exit_code: { type: 'integer' }, error: { type: 'string' },
    },
    required: ['stdout', 'stderr', 'exit_code'],
  },
  CellResult: {
    type: 'object',
    description: 'One output of a context cell: the last expression\'s value (text/plain, plus text/html, text/markdown or image/png when the object offers them) or a matplotlib figure (image/png, base64).',
    properties: { type: { type: 'string' }, data: { type: 'string' } },
    required: ['type', 'data'],
  },
  CellException: {
    type: 'object',
    description: 'The exception a context cell raised. ContextLost: the interpreter exited during the cell.',
    properties: { name: { type: 'string' }, value: { type: 'string' }, traceback: { type: 'string' } },
    required: ['name', 'value', 'traceback'],
  },
  RunCodeResult: {
    type: 'object',
    properties: {
      stdout: { type: 'string' }, stderr: { type: 'string' },
      exit_code: { type: 'integer' }, error: { type: 'string' },
      duration_ms: { type: 'integer' }, lang: { type: 'string' },
      context: { type: 'string', description: 'With a context: its name.' },
      results: { type: 'array', items: ref('CellResult'), description: 'With a context: the cell\'s outputs.' },
      exception: { oneOf: [ref('CellException'), { type: 'null' }], description: 'With a context: what the cell raised, or null.' },
      context_started: { type: 'boolean', description: 'With a context: this call started its interpreter, so earlier state is gone (first use, reset, or a cold boot).' },
      timed_out: { type: 'boolean', description: 'With a context: the cell was interrupted at timeout_ms; the context keeps its state.' },
    },
    required: ['stdout', 'stderr', 'exit_code'],
  },
  FsEntry: {
    type: 'object',
    properties: {
      name: { type: 'string' }, size: { type: 'integer' },
      mode: { type: 'integer' }, is_dir: { type: 'boolean' },
    },
    required: ['name', 'size', 'mode', 'is_dir'],
  },
  // One managed process, as the guest agent's registry reports it. Exited
  // records are INCLUDED for a retention window (default 600s) so a client that
  // was offline when the process finished still gets the exit code and the tail.
  ManagedProc: {
    type: 'object',
    properties: {
      handle: { type: 'string', description: 'Opaque id (p_…), unique per agent boot and stable across an in-place agent upgrade.' },
      pid: { type: 'integer' },
      cmd: { type: 'array', items: { type: 'string' } },
      started_at: { type: 'integer', description: 'Unix seconds.' },
      running: { type: 'boolean' },
      exit_code: { type: 'integer', description: 'Meaningless while `running` is true — the guest sends 0, not null.' },
      exited_at: { type: 'integer', description: 'Unix seconds; 0 while running.' },
      pty: { type: 'boolean' },
      timed_out: { type: 'boolean', description: 'The PROCESS hit its own timeout_ms and was killed. Not the same as a wait that timed out.' },
      stdout_len: { type: 'integer' },
      stderr_len: { type: 'integer' },
    },
    required: ['handle', 'pid', 'cmd', 'running', 'exit_code'],
  },
  ProcLogs: {
    type: 'object',
    properties: {
      handle: { type: 'string' },
      stdout: { type: 'string' },
      stderr: { type: 'string' },
      encoding: { type: 'string', enum: ['utf8', 'base64'], description: 'How to read stdout/stderr. utf8 replaces invalid byte sequences with U+FFFD; ask for base64 when the bytes matter.' },
      stdout_offset: { type: 'integer', description: 'ABSOLUTE byte count since process start. Send it back as ?stdout_offset= to continue at the next byte.' },
      stderr_offset: { type: 'integer' },
      stdout_dropped: { type: 'integer', description: 'Bytes evicted from the ring before this read reached them — a HOLE. Non-zero means the returned data starts at offset + dropped; surface it rather than concatenating across the gap.' },
      stderr_dropped: { type: 'integer' },
      running: { type: 'boolean' },
      drained: { type: 'boolean', description: 'Both output streams reached EOF. When false, final bytes may still arrive even if running is false.' },
      exit_code: { type: 'integer' },
      timed_out: { type: 'boolean' },
    },
    required: ['stdout', 'stderr', 'stdout_offset', 'stderr_offset', 'stdout_dropped', 'stderr_dropped', 'running', 'exit_code'],
  },
  SandboxLogs: {
    type: 'object',
    properties: {
      source: { type: 'string', description: 'The log that was read. Per runtime: a cell offers celld | boot, a microVM offers app.' },
      path: { type: 'string', description: 'Where that log lives inside the guest.' },
      sources: { type: 'array', items: { type: 'string' }, description: "Every source this sandbox's runtime offers, so a client can build its tabs from one call." },
      exists: { type: 'boolean', description: 'false when the file is not there (a plain sandbox has no pt-app.log); lines is then empty.' },
      lines: { type: 'array', items: { type: 'string' }, description: 'The last ?tail= lines (default 200, max 2000), oldest first, without line terminators.' },
      truncated: { type: 'boolean', description: 'The file has more lines than were returned.' },
    },
    required: ['source', 'path', 'sources', 'exists', 'lines', 'truncated'],
  },
  SandboxEvent: {
    type: 'object',
    description: 'One thing that happened to a sandbox. Fixed wording; nothing about the machines it ran on.',
    properties: {
      id: { type: 'string', description: 'Opaque event id; pass the last one as ?before= for the next page.' },
      time: { type: 'string', format: 'date-time' },
      type: {
        type: 'string',
        description: 'start_failed | start_retried | restore_refused | vm_exited | vm_lost | agent_unreachable | resume_deferred | resume_retried | memory_not_restored | memory_not_saved | stop_not_saved | archived | disk_pressure | disk_space_freed | disk_resized | resized_live | unsaved_writes_lost. New types may be added; treat an unknown one as informational.',
      },
      severity: { type: 'string', enum: ['info', 'warn', 'error'] },
      message: { type: 'string', description: 'A short sentence for people. Do not parse it; use `type`.' },
      detail: { type: 'object', additionalProperties: { type: 'number' }, description: 'Numeric facts for some types, e.g. used_pct and avail_bytes on disk_pressure, disk_gb and from_gb on disk_resized, freed_bytes on disk_space_freed. Empty otherwise.' },
    },
    required: ['id', 'time', 'type', 'severity', 'message', 'detail'],
  },
  SandboxEvents: {
    type: 'object',
    properties: {
      events: { type: 'array', items: ref('SandboxEvent'), description: 'Newest first.' },
      next_cursor: { type: ['string', 'null'], description: 'Pass as ?before= to read older events; null when there are none.' },
    },
    required: ['events', 'next_cursor'],
  },
  SandboxState: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      name: { type: ['string', 'null'] },
      orgId: { type: 'string' },
      templateId: { type: 'string' },
      hostId: { type: ['string', 'null'] },
      expires_at: { type: ['string', 'null'], format: 'date-time', description: 'Hard lifetime (ttl_seconds): deleted at this time; null = none.' },
      state: {
        type: 'string',
        // sandboxState.ts: what a row can hold, plus three values kept for
        // published clients (pending, failed-provision and lost are never written).
        enum: [...API_SANDBOX_STATES],
      },
      type: { type: 'string', enum: ['persistent', 'ephemeral'] },
      region: { type: ['string', 'null'] },
      datacenter: { type: ['string', 'null'] },
      agent_ready: { type: ['boolean', 'null'] },
      runtime_ready: { type: ['boolean', 'null'], description: "In-VM runtime's OWN readiness, distinct from agent_ready (the agent HTTP surface being up). true=runtime ready, false=running but runtime NOT ready (see runtime_reason), null=unknown (not running, stale, or image has no runtime health endpoint)." },
      runtime_reason: { type: ['string', 'null'], description: 'Machine-readable reason the runtime is not ready (e.g. "initial_opencode_session_failed"). Set only when runtime_ready is false.' },
      cpu: { type: 'integer' },
      ramMb: { type: 'integer' },
      diskGb: { type: 'integer' },
      gpus: { type: 'integer', description: 'GPUs held while it runs.' },
      gpuType: { type: ['string', 'null'], description: 'The gpu_type it was created with, kept for every later start; null = any model, or no GPU.' },
      gpu_model: { type: ['string', 'null'], description: 'The model of the GPUs it was last placed on, as a gpu_type; null = no GPU, not started yet, or a host of several models.' },
      runtime: { type: 'string', description: 'Execution backend; one of GET /v1/runtimes. Default microvm.' },
      worker: { type: ['string', 'null'], description: "A cell's Worker: its folder under the org's storage prefix (workers/<name>). Only with a runtime that manages its own storage; null = the org root." },
      pool: { type: ['string', 'null'], description: 'Host pool the create was placed by: the one it asked for (`pool`), or its organization\'s default pool when it named none and one is set; null = none, the general fleet only.' },
      poolFallback: { type: ['string', 'null'], description: "The create's `pool_fallback` ('any' | 'none'); null without a pool. Also governs later re-placements of this sandbox." },
      placedPool: { type: ['string', 'null'], description: "Host pool the sandbox actually landed in ('general' or e.g. 'fast'). pool='fast' with placedPool='general' is a spillover. null for sandboxes placed before host pools existed." },
      vsockCid: { type: ['integer', 'null'] },
      internalIp: { type: ['string', 'null'] },
      exposedPorts: { type: 'array', items: { type: 'integer' } },
      metadata: { type: 'object', additionalProperties: true },
      errorMessage: { type: ['string', 'null'] },
      createdAt: { type: 'string' },
      startedAt: { type: ['string', 'null'] },
      stoppedAt: { type: ['string', 'null'] },
      memory_saved: { type: ['boolean', 'null'], description: 'Whether the latest stop saved memory. true=the next start resumes memory and processes, false=the stop saved only the disk and the next start cold-boots it (every process is gone), null=unknown (the sandbox has not stopped since it last ran, or its host does not report it).' },
      deletedAt: { type: ['string', 'null'] },
      autoResume: { type: 'boolean', description: 'Whether an inbound request to an exposed port wakes the sandbox while it is stopped or archived. Set at create (auto_resume) or with PATCH.' },
      max_cost_usd: { type: ['number', 'null'], description: 'Spend cap for this sandbox over its life, in dollars (set at create or with PATCH); null = none.' },
      volume_mounts: { type: 'array', items: ref('VolumeMount'), description: 'Present when Volumes are enabled for the org.' },
      root_disk: { oneOf: [ref('RootDisk'), { type: 'null' }], description: "The sandbox's root disk when it boots from a volume (root_volume); null otherwise. warning is non-null when the disk is not being saved." },
      scratch_disk: { oneOf: [ref('ScratchDisk'), { type: 'null' }], description: "The sandbox's scratch disk (created with scratch_gb): a local disk at /scratch that is never saved or replicated; null when it has none." },
      work_disk: { oneOf: [ref('WorkDisk'), { type: 'null' }], description: "The sandbox's exclusive (single-writer) work volume, usually at /work; null when it has none. Shaped like root_disk without its size fields. warning is non-null when it is not being saved." },
      home_disk: { oneOf: [ref('WorkDisk'), { type: 'null' }], description: "The sandbox's writable mount of a Drive under /home (for example /home/dev), shaped like work_disk; null when it has none. Carries the same bounded RPO." },
    },
    required: ['id', 'name', 'state', 'cpu', 'ramMb', 'diskGb', 'createdAt'],
  },
  RootDisk: {
    type: 'object',
    description: 'Whether a sandbox that boots from a volume is saving its disk.',
    properties: {
      volume_id: { type: 'string' },
      mount_id: { type: 'string' },
      state: { type: 'string', description: 'The root mount state as-is (mounted, unflushed, parked, pending, pulling, ...).' },
      saved_at: { type: ['string', 'null'], description: 'When the disk was last saved (last commit), ISO 8601.' },
      unsaved_bytes: { type: 'integer', description: 'Bytes changed since the last save; 0 when the only change is the filesystem bookkeeping every idle disk carries (8 KiB or less: its superblocks).' },
      warning: { oneOf: [ref('RootDiskWarning'), { type: 'null' }], description: 'Non-null when the disk is not being saved, or has not finished saving.' },
      unsaved_age_s: { type: ['integer', 'null'], description: 'Seconds since the oldest change that is not saved yet; 0 when everything is saved, null when the host does not report it. Present only where the enforced save limit (RPO) is on for the org.' },
      backpressure: { type: 'boolean', description: 'The host is slowing the disk\'s writes until a save lands (the unsaved changes are close to the RPO). Present only where the RPO is on for the org.' },
      rpo_target_s: { type: 'integer', description: 'The bounded RPO: the most seconds of saved work a host loss may cost this disk while storage accepts saves. Past it unsaved_age_s means the bound is broken (an alert pages). Present only where the RPO is on for the org.' },
    },
    required: ['volume_id', 'mount_id', 'state', 'saved_at', 'unsaved_bytes', 'warning'],
  },
  ScratchDisk: {
    type: 'object',
    description: 'A never-saved, never-replicated local disk at /scratch for rebuildable data: caches, package stores, node_modules, build output, Docker and dev databases. Lost when its host is lost or it is evicted; the sandbox rebuilds it.',
    properties: {
      size_gb: { type: 'integer', description: 'Its size in GiB (the most it can hold).' },
      allocated_bytes: { type: 'integer', description: 'What it is billed on: the bytes it holds on its host, rounded up to a whole GiB, refreshed at most every 15 minutes unless it moves by 10% or more.' },
      host_id: { type: ['string', 'null'], description: 'The host that holds it. A start prefers this host; a start elsewhere begins with an empty disk.' },
      state: { type: 'string', description: 'pending, present or evicted. pending: not yet reported by its host; present: on its host; evicted: gone (stopped 7 days, host disk pressure, or a start elsewhere), the next start makes a new empty one.' },
      expires_at: { type: ['string', 'null'], description: 'When a stopped sandbox\'s disk is evicted (7 days after the stop), ISO 8601; null while it runs.' },
    },
    required: ['size_gb', 'allocated_bytes', 'host_id', 'state', 'expires_at'],
  },
  WorkDisk: {
    type: 'object',
    description: 'Whether a sandbox\'s work volume (exclusive, single writer) or home volume (shared) is saving.',
    properties: {
      volume_id: { type: 'string' },
      mount_id: { type: 'string' },
      path: { type: 'string', description: 'Where it is mounted in the sandbox (usually /work).' },
      state: { type: 'string', description: 'The mount state as-is (mounted, unflushed, parked, pending, ...).' },
      saved_at: { type: ['string', 'null'], description: 'When it was last saved (last commit), ISO 8601.' },
      unsaved_bytes: { type: 'integer', description: 'Bytes changed since the last save; 0 when the only change is the filesystem bookkeeping every idle disk carries (8 KiB or less: its superblocks).' },
      warning: { oneOf: [ref('RootDiskWarning'), { type: 'null' }], description: 'Non-null when it is not being saved, or has not finished saving.' },
      unsaved_age_s: { type: ['integer', 'null'], description: 'Seconds since the oldest change that is not saved yet; 0 when everything is saved, null when the host does not report it. Present only where the RPO is on for the org.' },
      backpressure: { type: 'boolean', description: 'The host is slowing its writes until a save lands. Present only where the RPO is on for the org.' },
      rpo_target_s: { type: 'integer', description: 'The bounded RPO: the most seconds of saved work a host loss may cost this volume while storage accepts saves. Present only where the RPO is on for the org.' },
    },
    required: ['volume_id', 'mount_id', 'path', 'state', 'saved_at', 'unsaved_bytes', 'warning'],
  },
  RootDiskWarning: {
    type: 'object',
    properties: {
      code: { type: 'string', description: "Machine-readable: the host error's leading token (e.g. tree_too_large), commit_failed, unflushed, or unsaved_age (changes older than the RPO limit are not saved yet)." },
      message: { type: 'string', description: 'A sentence for humans that leads with the consequence and says how to recover.' },
      detail: { type: ['string', 'null'], description: 'The raw error the host reported.' },
    },
    required: ['code', 'message', 'detail'],
  },
  SandboxCreated: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      name: { type: ['string', 'null'] },
      state: { type: 'string' },
      host_id: { type: 'string' },
      via: { type: 'string' },
      pool: { type: ['string', 'null'], description: 'Host pool requested; null = none.' },
      pool_fallback: { type: ['string', 'null'], description: "'any' | 'none'; null without a pool." },
      placed_pool: { type: ['string', 'null'], description: "Host pool it landed in ('general' or the requested pool)." },
      gpu_type: { type: 'string', description: 'Present when the create set gpu_type.' },
      expires_at: { type: 'string', format: 'date-time', description: 'Present when the create set ttl_seconds (or runner): the sandbox is deleted at this time.' },
      runner: ref('RunnerInfo'),
      exposed: { type: 'array', items: ref('ExposedPort') },
      volume_mounts: { type: 'array', items: ref('VolumeMount') },
      mounts_unavailable: { type: 'boolean', description: 'Present (true) only when the volume mounts could not be read just now; the sandbox exists. Read GET /v1/sandboxes/{id} for them.' },
      volume_mount_failures: { type: 'array', items: ref('VolumeMountFailure'), description: 'Present only when an optional mount (required: false) has no mount because its volume did not resolve.' },
    },
    required: ['id', 'state'],
  },
  ExecResponse: {
    type: 'object',
    properties: { result: ref('ExecResult'), error: { type: 'string' } },
    required: ['result'],
  },
  Region: {
    type: 'object',
    properties: {
      region: { type: 'string' }, label: { type: 'string' },
      gpuAvailable: { type: 'boolean' },
      api_url: { type: 'string', description: 'The API host that serves this region, e.g. https://us-east.api.platinum.dev; the default API host for a region without one of its own. Calls about a sandbox or browser in the region may go straight to it.' },
    },
    required: ['region'],
  },
  GpuCapacity: {
    type: 'object',
    description: 'GPUs a sandbox can be placed on in this region now.',
    properties: {
      gpuTotal: { type: 'integer' }, gpuAllocated: { type: 'integer' }, gpuFree: { type: 'integer' },
      models: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            type: { type: 'string', description: 'What to pass as `gpu_type`: a name such as `h100`, or a PCI vendor:device id for a model without one.' },
            total: { type: 'integer' }, allocated: { type: 'integer' }, free: { type: 'integer' },
            price_usd_hour: { type: ['number', 'null'], description: 'USD per GPU-hour, on top of vCPU, RAM and disk. 0: not charged. null: the boards of this type are not all one price; see price_usd_hour_min and price_usd_hour_max.' },
            price_usd_hour_min: { type: 'number', description: 'The lowest price of a board of this type.' },
            price_usd_hour_max: { type: 'number', description: 'The highest price of a board of this type.' },
          },
          required: ['type', 'total', 'allocated', 'free', 'price_usd_hour', 'price_usd_hour_min', 'price_usd_hour_max'],
        },
      },
    },
    required: ['gpuTotal', 'gpuAllocated', 'gpuFree', 'models'],
  },
  TemplateInfo: {
    type: 'object',
    properties: {
      id: { type: 'string' }, name: { type: 'string' },
      version: { type: 'string' }, state: { type: 'string' },
    },
    required: ['id', 'name', 'state'],
  },
  // ── Volumes v1 ──
  VolumeRetention: {
    description: 'A Disk\'s own history retention, in place of the default policy (the newest 50 commits and every commit of the last 7 days, thinned to one per 10 minutes once older than an hour). never_expire: no commit ever expires or is thinned; the volume\'s stored-bytes budget is the larger of limits.vol_never_expire_stored_bytes (400 GiB by default) and size_bytes x 4 (vol.stored_bytes_factor), or max_stored_bytes when that is smaller. window: the default rule with these numbers. A change by PATCH applies at the next hourly retention run; from never_expire to a window, that run expires the history outside the window. A Drive takes none (400), and a Disk with one is never converted to a Drive.',
    oneOf: [
      { type: 'object', additionalProperties: false, required: ['mode'], properties: {
        mode: { type: 'string', const: 'never_expire' },
        max_stored_bytes: { type: ['integer', 'null'], minimum: 1073741824, description: 'A lower stored-bytes budget for this volume, history and pending uploads included: 1 GiB up to limits.vol_never_expire_stored_bytes (400 GiB by default). The budget is the smaller of this and the budget without it (the larger of that setting and size_bytes x 4, vol.stored_bytes_factor), so it never raises a budget. Absent or null: the budget without it.' },
      } },
      { type: 'object', additionalProperties: false, required: ['mode', 'days', 'keep_last'], properties: {
        mode: { type: 'string', const: 'window' },
        days: { type: 'integer', minimum: 1, maximum: 3650, description: 'Every commit younger than this many days is kept (the head\'s thinned to one per 10 minutes once older than an hour, except a write, restore or fork, and any commit that names on_behalf_of or message).' },
        keep_last: { type: 'integer', minimum: 1, maximum: 100000, description: 'The newest this many head commits are kept, however old.' },
      } },
    ],
  },
  Volume: {
    type: 'object',
    description: 'A persistent volume: a chain of commits. Mounts are private working copies; nobody sees a write until it is committed.',
    properties: {
      id: { type: 'string', description: 'vol_<ulid>' },
      name: { type: 'string' },
      kind: { type: 'string', enum: ['volume'] },
      type: { type: 'string', enum: ['sharedfs', 'block'], description: 'How the volume is mounted, fixed at create. sharedfs is a Drive: one live file system every mount reads and writes at once. block is a Disk: a private copy per mount, shared by commits.' },
      temporary: { type: 'boolean', description: 'Deleted 10 minutes after its last heartbeat or live mount.' },
      head_commit_id: { type: ['string', 'null'] },
      size_limit_bytes: { type: 'integer', description: 'The filesystem size; the tier cap.' },
      logical_bytes: { type: 'integer', description: 'Bytes used by files at the head.' },
      unique_bytes: { type: 'integer', description: 'Stored bytes billed to this volume, sampled daily.' },
      file_count: { type: 'integer' },
      region: { type: ['string', 'null'] },
      forked_from: { type: ['object', 'null'], properties: { volume_id: { type: 'string' }, commit_id: { type: 'string' } } },
      created_at: { type: 'string' },
      updated_at: { type: 'string' },
      last_commit_at: { type: ['string', 'null'] },
      live_mounts: { type: 'integer' },
      mounted_by: { type: 'array', description: 'GET /v1/volumes only: up to three of the sandboxes that have the volume mounted now, oldest mount first.', items: { type: 'object', properties: { id: { type: 'string' }, name: { type: ['string', 'null'] } }, required: ['id', 'name'] } },
      mount_summary: { type: 'object', description: 'GET /v1/volumes only: who has the volume mounted now. sandboxes: distinct sandboxes; read_only: read-only live mounts; user_count: distinct people who created those sandboxes (an API key\'s sandbox counts its key\'s creator); users: up to five of them, most sandboxes first. A creator who left the organization has null name, email and image.', properties: {
        sandboxes: { type: 'integer' }, read_only: { type: 'integer' }, user_count: { type: 'integer' },
        users: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, name: { type: ['string', 'null'] }, email: { type: ['string', 'null'] }, image: { type: ['string', 'null'] }, sandboxes: { type: 'integer' } }, required: ['id', 'name', 'email', 'image', 'sandboxes'] } },
      }, required: ['sandboxes', 'read_only', 'user_count', 'users'] },
      source: { oneOf: [ref('VolumeSource'), { type: 'null' }], description: 'The connected bucket, when one is.' },
      retention: { oneOf: [ref('VolumeRetention'), { type: 'null' }], description: 'The volume\'s own history retention (PATCH); null: the default policy.' },
      durability: { type: 'string', description: 'The volume\'s setting (PATCH): "async" (default) or "fsync". "fsync" makes an acknowledged fsync survive losing the host only on a sandbox\'s root disk or an exclusive mount, on a host that supports it, from the mount\'s next start; every other mount runs "commit". Each mount\'s durability says what it gets.' },
      durability_effective: { type: ['string', 'null'], description: 'GET and PATCH /v1/volumes/{v} only: what the volume\'s live writable mounts run now. "fsync" when every one runs "peer"; "async" when any runs "commit" (see durability_fallback_reason); null when an "fsync" volume has none. A running mount keeps the level it was opened with until its next start, so after a change to durability this reads the old level until then.' },
      durability_fallback_reason: { type: ['string', 'null'], description: 'GET and PATCH /v1/volumes/{v} only: why durability_effective is not "fsync" for an "fsync" volume (read_only, sub_path, shared_mount, no_host, host_too_old, restart_pending: the first such mount\'s reason; not_mounted); null otherwise.' },
    },
    required: ['id', 'name', 'kind', 'temporary', 'head_commit_id', 'size_limit_bytes', 'created_at'],
  },
  VolumeSourceRun: {
    type: 'object',
    description: 'One sync run of a connected bucket: what it copied, kept and refused.',
    properties: {
      id: { type: 'string', description: 'vsr_<ulid>' },
      direction: { type: 'string', enum: ['import', 'export', 'verify'] },
      state: { type: 'string', enum: ['queued', 'running', 'done', 'failed', 'canceled'] },
      created_at: { type: 'string' }, started_at: { type: ['string', 'null'] }, finished_at: { type: ['string', 'null'] },
      copied: { type: 'integer' }, copied_bytes: { type: 'integer' }, unchanged: { type: 'integer' },
      skipped: { type: 'integer', description: 'Keys that cannot be files, and paths only on one side (deletes are never copied).' },
      conflicts: { type: 'integer', description: 'Changed in both the bucket and the volume since the last sync; neither side was written.' },
      failed: { type: 'integer', description: 'Copies that failed; for a verify run, objects missing from the volume or different in size or content.' },
      scanned: { type: 'integer', description: 'Objects of the bucket listing an import or verify has gone through.' },
      scanned_bytes: { type: 'integer', description: 'The listed sizes of those objects.' },
      resumable: { type: 'boolean', description: 'A failed or cancelled import that POST .../source/sync with resume: true continues from where it stopped.' },
      summary: { type: 'object', additionalProperties: { type: 'number' }, description: 'A verify run\'s counts: objects, bytes, missing, not_a_file, size_mismatch, content_mismatch, md5_checked, sha256_checked, gone, changed.' },
      problems: { type: 'array', maxItems: 100, items: { type: 'object', properties: { path: { type: 'string' }, reason: { type: 'string' } }, required: ['path', 'reason'] } },
      error: { type: ['object', 'null'], properties: { code: { type: 'string' }, message: { type: 'string' } } },
    },
    required: ['id', 'direction', 'state', 'created_at', 'copied', 'conflicts'],
  },
  VolumeSource: {
    type: 'object',
    description: 'A bucket connected to a volume. Its access keys are never returned.',
    properties: {
      id: { type: 'string', description: 'vsrc_<ulid>' },
      provider: { type: 'string', enum: ['aws', 'r2', 'gcs', 'tigris', 'custom'] },
      endpoint: { type: 'string' }, region: { type: 'string' }, bucket: { type: 'string' },
      prefix: { type: 'string', description: 'Keys under it are the volume files; empty for the whole bucket.' },
      state: { type: 'string', enum: ['importing', 'exporting', 'verifying', 'ready', 'error'] },
      error: { type: ['object', 'null'], properties: { code: { type: 'string' }, message: { type: 'string' } } },
      last_import_at: { type: ['string', 'null'] }, last_export_at: { type: ['string', 'null'] }, created_at: { type: 'string' },
      last_run: { oneOf: [ref('VolumeSourceRun'), { type: 'null' }] },
    },
    required: ['id', 'provider', 'endpoint', 'region', 'bucket', 'prefix', 'state', 'created_at'],
  },
  VolumeSourceInput: {
    type: 'object',
    description: 'A bucket to connect. Amazon S3, Google Cloud Storage and Tigris fill the endpoint; Cloudflare R2 takes the account endpoint; custom takes any https S3 endpoint.',
    properties: {
      provider: { type: 'string', enum: ['aws', 'r2', 'gcs', 'tigris', 'custom'] },
      bucket: { type: 'string' }, prefix: { type: 'string' },
      region: { type: 'string', description: 'Default us-east-1 for aws, auto otherwise.' },
      endpoint: { type: 'string', description: 'r2: the https account origin. custom: an https origin, optionally with the path the S3 API is served under (https://host/storage/v1/s3).' },
      access_key_id: { type: 'string', writeOnly: true }, secret_access_key: { type: 'string', writeOnly: true },
      session_token: { type: 'string', writeOnly: true, description: 'Temporary credentials\' session token; sealed with the keys.' },
    },
    required: ['provider', 'bucket', 'access_key_id', 'secret_access_key'],
  },
  LegacyVolume: {
    type: 'object',
    description: 'A volume of a retired storage engine. Read-only and not billed; listed until an operator imports it into a v1 volume and retires it.',
    properties: {
      id: { type: 'string' },
      name: { type: 'string' },
      legacy: { type: 'boolean', enum: [true] },
      read_only: { type: 'boolean', enum: [true] },
      engine: { type: ['string', 'null'], description: 'The retired engine: local, object_fuse or juicefs.' },
      size_limit_bytes: { type: 'integer' },
      state: { type: 'string' },
      retired: { type: 'boolean', description: 'Its data was imported (or given up) and the row is kept for the record.' },
      created_at: { type: ['string', 'null'] },
    },
    required: ['id', 'name', 'legacy', 'read_only', 'engine', 'size_limit_bytes', 'state', 'retired', 'created_at'],
  },
  VolumeDiffSide: {
    type: 'object',
    properties: {
      type: { type: 'string', enum: ['file', 'dir', 'symlink', 'other'] },
      size: { type: 'integer' },
      mode: { type: 'integer', description: 'Permission bits (mode & 07777).' },
      mtime: { type: 'integer', description: 'Unix milliseconds.' },
    },
    required: ['type', 'size', 'mode', 'mtime'],
  },
  VolumeDiffChange: {
    type: 'object',
    properties: {
      status: { type: 'string', enum: ['added', 'modified', 'deleted', 'renamed'] },
      path: { type: 'string', description: 'Path in `to` (in `from` for a delete).' },
      old_path: { type: ['string', 'null'], description: 'Path in `from`, for a rename.' },
      type: { type: 'string', enum: ['file', 'dir', 'symlink', 'other'] },
      before: { oneOf: [ref('VolumeDiffSide'), { type: 'null' }] },
      after: { oneOf: [ref('VolumeDiffSide'), { type: 'null' }] },
    },
    required: ['status', 'path', 'old_path', 'type', 'before', 'after'],
  },
  FileEntry: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Absolute path within the volume.' },
      type: { type: 'string', enum: ['file', 'dir', 'symlink', 'other'] },
      size: { type: 'integer' },
      mtime: { type: 'integer', description: 'Unix milliseconds.' },
      version: { type: 'string', description: 'Drives: the file\'s version, its read ETag and the If-Match a write names. Equal versions are the same bytes.' },
    },
    required: ['path', 'type', 'size', 'mtime'],
  },
  VolumeStat: {
    allOf: [
      ref('FileEntry'),
      {
        type: 'object',
        properties: {
          mode: { type: 'integer' }, uid: { type: 'integer' }, gid: { type: 'integer' },
          symlink_target: { type: ['string', 'null'] },
          version: { type: ['string', 'null'], description: 'Id of the commit that last changed this entry.' },
          commit_id: { type: 'string', description: 'The commit that was read.' },
        },
      },
    ],
  },
  PathReport: {
    type: 'object',
    properties: { path: { type: 'string' }, reason: { type: 'string' } },
    required: ['path', 'reason'],
  },
  OnBehalfOf: {
    type: 'object',
    description: 'Who the authenticated caller wrote a commit for, in the caller\'s own vocabulary. Stored and returned as given, never interpreted, and recorded beside `author`, never in its place. Each field: not blank, no control characters, no bidirectional controls (U+202A-U+202E, U+2066-U+2069) and no line or paragraph separator (U+2028, U+2029). A value is blank when nothing is left after every code point of Unicode general category C (control, format, unassigned, private use, surrogate) or Z (separators) and the filler characters U+115F, U+1160, U+3164, U+FFA0 and U+2800 are taken out: spaces, zero-width spaces, word joiners or soft hyphens alone, for example. Beside a visible character, the direction marks (U+200E, U+200F, U+061C) and the joiners (U+200C, U+200D) are accepted.',
    properties: {
      kind: { type: 'string', minLength: 1, maxLength: 32, description: 'e.g. user, agent, system.' },
      id: { type: 'string', minLength: 1, maxLength: 128, description: 'An opaque id in the caller\'s system.' },
      label: { type: 'string', minLength: 1, maxLength: 200, description: 'A display name.' },
    },
    required: ['kind', 'id', 'label'],
    additionalProperties: false,
  },
  VolumeConvertRun: {
    type: 'object',
    description: 'A volume\'s latest conversion between a Disk and a Drive (POST /v1/volumes/{v}/convert). Kept by the control plane, so any of them answers it, after a restart too.',
    properties: {
      id: { type: 'string', description: 'vcr_…; absent when state is none.' },
      volume_id: { type: 'string' },
      to: { type: 'string', enum: [...CONVERT_TARGETS] },
      state: { type: 'string', enum: ['none', 'running', 'done', 'interrupted'], description: 'none: never asked. running: being converted. done: see result. interrupted: the control plane running it stopped; the volume is unchanged unless type says it flipped, and a new POST resumes.' },
      result: { type: ['string', 'null'], enum: ['converted', 'already', 'blocked', 'busy', 'failed', 'rolled_back', null], description: 'converted: the volume is now what to names. busy: a sandbox held the mount (a process had a file or its cwd there, or its image cannot seal the mount path); the volume stayed as it was and converts on a later POST, once that sandbox is stopped. blocked or failed: stayed as it was, detail says why. rolled_back (to shared only): the Drive mounts could not be attached, so the volume went back to a Disk. null while running.' },
      step: { type: ['string', 'null'], description: 'Where it stopped: check, copy, seal, fence, settle, final, flip, attach (to shared); check, fence, write_back, flip, reattach (to block).' },
      detail: { type: ['string', 'null'], description: 'Why it stopped; for a finished run to a Disk, what the Disk could not carry (links, hard links as separate files, skipped special entries).' },
      live_mounts: { type: ['integer', 'null'], description: 'Running sandboxes switched without a restart.' },
      pause_ms: { type: ['integer', 'null'], description: 'How long writes under the mount path were refused (EPERM) while the mounts were switched.' },
      started_at: { type: 'string', format: 'date-time' },
      finished_at: { type: ['string', 'null'], format: 'date-time' },
      type: { type: 'string', enum: ['block', 'sharedfs'], description: 'The volume\'s type now (GET only).' },
    },
    required: ['volume_id', 'state'],
  },
  VolumeCommit: {
    type: 'object',
    properties: {
      id: { type: 'string' }, volume_id: { type: 'string' },
      seq: { type: ['integer', 'null'], description: 'Position on the head chain; null for a side commit.' },
      on_head: { type: 'boolean' },
      kind: { type: 'string', enum: ['init', 'fast', 'side', 'merge', 'api', 'restore', 'fork', 'import', 'orphan'] },
      parent_id: { type: ['string', 'null'] }, base_id: { type: ['string', 'null'] },
      merged_from: { type: 'array', items: { type: 'string' } },
      author: { type: 'object', properties: { kind: { type: 'string' }, id: { type: ['string', 'null'] }, mount_id: { type: ['string', 'null'] } } },
      on_behalf_of: { oneOf: [ref('OnBehalfOf'), { type: 'null' }], description: 'Who the author wrote this commit for, as the file write, upload, copy, move, removal, new folder or restore named it; null when it named none. A merge commit carries the pair of the side commits it merged when every one carries the same pair, else null (each side commit keeps its own: include_side=true). Null on a Drive\'s own commits, and on commits no API call names (fork, a sandbox mount\'s commit, bucket-source sync, internal rewind, a conversion). A volume that was converted from a Disk to a Drive keeps its earlier Disk commits in its history, each with the pair it was recorded with.' },
      message: { type: ['string', 'null'], description: 'Why, paired with on_behalf_of: same sources and the same merge rule. Null on a Drive\'s own commits; the earlier Disk commits of a volume converted from a Disk to a Drive keep theirs.' },
      created_at: { type: 'string' },
      logical_bytes: { type: 'integer' }, file_count: { type: 'integer' },
      overwritten_count: { type: 'integer' },
      tags: { type: 'array', items: { type: 'string' } },
      redacted_at: { type: ['string', 'null'], description: 'When the version was redacted (POST …/redactions): its files are deleted, its message is the fixed text "This version was redacted.", author and on_behalf_of stay. Every other read of it answers 410 version_redacted. Null otherwise.' },
      stats: { type: 'object', additionalProperties: true },
      overwritten: { type: 'array', items: ref('PathReport'), description: 'Only on GET …/commits/{ref}.' },
      skipped: { type: 'array', items: ref('PathReport'), description: 'Only on GET …/commits/{ref}.' },
    },
    required: ['id', 'volume_id', 'on_head', 'kind', 'created_at'],
  },
  VolumeRedaction: {
    type: 'object',
    description: 'One redaction of a Disk\'s versions. Never holds file content: removed_paths are the paths each redacted version added or changed.',
    properties: {
      id: { type: 'string' }, volume_id: { type: 'string' },
      state: { type: 'string', enum: ['running', 'cleaning', 'done', 'failed'], description: 'running: the host computes or scrubs. cleaning: the versions are redacted; the bucket writes and deletes are retried until they land. done. failed: see error; nothing was changed.' },
      dry_run: { type: 'boolean' },
      commits: { type: 'array', items: { type: 'string' } },
      reason: { type: 'string' },
      requested_by: { type: 'object', properties: { api_key_id: { type: ['string', 'null'] }, user_id: { type: ['string', 'null'] } } },
      created_at: { type: 'string' }, finished_at: { type: ['string', 'null'] },
      removed_paths: { type: 'array', items: { type: 'object', properties: { commit_id: { type: 'string' }, paths: { type: 'array', items: { type: 'string' } } } } },
      plan: {
        type: 'object',
        properties: {
          versions: { type: 'array', items: { type: 'object', properties: { commit_id: { type: 'string' }, base_id: { type: ['string', 'null'], description: 'The version its content is measured against.' }, sub_path: { type: 'string' } } } },
          holders: { type: 'array', description: 'Kept versions that hold the content: live (a file, a journal that needs recovery, filesystem metadata) blocks the redaction; residue and clean-journal units are zeroed.', items: { type: 'object', properties: { commit_id: { type: 'string' }, live: { type: 'array', items: { type: 'object', properties: { path: { type: ['string', 'null'] }, owner: { type: 'string', enum: ['file', 'journal', 'metadata'] }, units: { type: 'integer' } } } }, residue_units: { type: 'integer' }, journal_units: { type: 'integer' } } } },
          scrub: { type: 'array', items: { type: 'string' }, description: 'The holders that get a new image with the units zeroed; every file reads as before.' },
          units: { type: ['integer', 'null'], description: '4 KiB units of redacted content.' },
          journal_units: { type: ['integer', 'null'] },
          forks: { type: 'array', items: { type: 'object', properties: { volume_id: { type: 'string' }, name: { type: 'string' }, commit_id: { type: 'string' } } } },
          blockers: { type: ['object', 'null'], additionalProperties: true, description: 'mounts, replicas, uploads, merges, unflushed, sub_path_versions.' },
          refusal: { type: ['object', 'null'], additionalProperties: true, description: 'The refusal the redaction would get (dry run) or got.' },
        },
      },
      error: { type: ['object', 'null'], additionalProperties: true },
    },
    required: ['id', 'volume_id', 'state', 'dry_run', 'commits', 'reason', 'created_at', 'plan'],
  },
  CommitResult: {
    type: 'object',
    description: 'The outcome of one commit. `merged`: someone committed first and the changed paths were laid over the new head (per-file last write wins); `overwritten` lists newer paths this commit replaced, `skipped` the deletes that lost.',
    properties: {
      commit_id: { type: 'string' },
      outcome: { type: 'string', enum: ['fast', 'merged', 'queued', 'noop'] },
      head_commit_id: { type: 'string' },
      overwritten: { type: 'array', items: ref('PathReport') },
      skipped: { type: 'array', items: ref('PathReport') },
      overwritten_count: { type: 'integer' },
      duration_ms: { type: 'integer' },
    },
    required: ['commit_id', 'outcome', 'head_commit_id', 'overwritten', 'skipped'],
  },
  SharedfsFileWrite: {
    type: 'object',
    description: 'A Drive\'s answer to a new folder or link, a move, a removal or an attribute change: the write is live on every mount, and stamp names the Drive\'s version that holds it.',
    properties: {
      outcome: { type: 'string', enum: ['created', 'moved', 'removed', 'updated'] },
      commit_id: { type: 'string', description: 'The same value as stamp.' },
      stamp: { type: 'string' },
      path: { type: 'string', description: 'The folder created, the path moved to, or the path removed.' },
    },
    required: ['outcome', 'commit_id', 'stamp', 'path'],
  },
  VolumeMount: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'vm_<ulid>' },
      sandbox_id: { type: 'string' }, volume_id: { type: 'string' }, volume_name: { type: ['string', 'null'] },
      mount_path: { type: 'string' }, read_only: { type: 'boolean' },
      subdir: { type: 'string', description: '"/" for the whole volume.' },
      state: { type: 'string', enum: ['pending', 'mounted', 'pulling', 'unmounting', 'unmounted', 'unflushed', 'parked', 'lost', 'failed'] },
      generation: { type: 'integer' },
      base_commit_id: { type: ['string', 'null'] }, mounted_commit_id: { type: ['string', 'null'] },
      pinned_commit_id: { type: ['string', 'null'], description: 'Set when the mount was opened at a ref: it serves this commit for its whole life.' },
      last_commit_id: { type: ['string', 'null'] }, last_commit_at: { type: ['string', 'null'] },
      dirty_bytes: { type: 'integer' }, unflushed: { type: 'boolean' },
      error: { type: ['string', 'null'], description: 'Why the mount could not last catch up, commit or pull; null when the last attempt worked.' },
      share: { type: 'string', enum: ['node', 'private'], description: 'The share mode the attach asked for ("private" when it named none).' },
      share_effective: { type: 'string', enum: ['node', 'private'], description: 'What the mount runs: "node" for a Drive (shared live), "private" for a Disk (its own copy).' },
      share_fallback_reason: { type: ['string', 'null'], description: 'Why a "node" request runs private: "block_private" (a Disk mount is always private). Mounts made earlier may show an older reason. null otherwise.' },
      stale: { type: 'boolean', description: 'The volume\'s head holds a commit after the one this mount shows that the mount did not write: it does not see that change until a pull. A commit from a stale private mount is merged. Always false for node-shared, pinned and ended mounts.' },
      durability: { type: 'string', enum: ['commit', 'node', 'peer'], description: 'When a write through the mount is safe from the loss of its host. "commit": once a commit carrying it is stored, not when fsync returns. "peer": an acknowledged fsync is already off the host; only a root disk or exclusive mount of a volume with durability "fsync", on a host that supports it. The level the mount was opened with: a change to the volume\'s durability reaches a running mount at its next start.' },
      durability_fallback_reason: { type: ['string', 'null'], description: 'Why a mount of a volume with durability "fsync" runs "commit": read_only, sub_path, shared_mount (not the volume\'s single writer: only a root disk or exclusive mount can be), no_host, host_too_old, restart_pending (opened before the volume asked for "fsync"; its next start runs "peer"). null otherwise.' },
      exclusive: { type: 'boolean', description: 'The volume\'s one writer (create option exclusive): no other mount of the volume exists while this one does, and its commits only move the head forward.' },
      required: { type: 'boolean', description: 'false: the mount was asked for with required: false, and never fails its create or attach. While it cannot be mounted it is held by the platform: state "pending" or "failed" with a code.' },
      code: { type: ['string', 'null'], description: 'Machine code of the mount\'s last failure; null when it never failed or is mounted since. For an optional mount held "pending" (retried with backoff): sub_path_deriving, sub_path_derive_failed, volume_head_missing, gateway_unavailable, volume_flushing, volume_busy, volume_locked, volume_in_use, root_volume_in_use, quota_exceeded, host_cannot_mount, device_open_failed, guest_mount_failed, volume_daemon_unavailable, attach_failed, unavailable. Held "failed" (retried when the volume\'s head or the size cap changes): sub_path_too_large, sub_path_not_found, not_a_directory, ref_not_found, ref_expired, conflict, template_lacks_volume_support, volume_store_mismatch, mount_path_in_use, mount_path_not_directory, mount_path_invalid. An optional mount whose volume does not resolve (volume_not_found, volume_in_other_region) has no mount: see the create response\'s volume_mount_failures.' },
      retry_at: { type: ['string', 'null'], description: 'When the platform next tries a held "pending" optional mount; null otherwise.' },
      attempts: { type: 'integer', description: 'How many times the platform has tried a held optional mount again.' },
      bytes: { type: ['integer', 'null'], description: 'Older mounts only (sub_path_too_large): the size of the folder.' },
      max_bytes: { type: ['integer', 'null'], description: 'Older mounts only (sub_path_too_large): the folder cap they were judged by.' },
      created_at: { type: 'string' },
    },
    required: ['id', 'sandbox_id', 'volume_id', 'mount_path', 'read_only', 'state'],
  },
  VolumeMountFailure: {
    type: 'object',
    description: 'An optional mount (required: false) of a create that has no mount at all, because its volume did not resolve. Only in the create response; the sandbox boots without it.',
    properties: {
      mount_path: { type: 'string' }, volume: { type: 'string', description: 'The volume as the request named it.' },
      subdir: { type: 'string' }, read_only: { type: 'boolean' }, required: { type: 'boolean', description: 'Always false.' },
      state: { type: 'string', description: 'Always "failed".' },
      code: { type: 'string', description: 'volume_not_found or volume_in_other_region.' },
      error: { type: 'string' },
    },
    required: ['mount_path', 'volume', 'state', 'code', 'error'],
  },
  VolumeTag: {
    type: 'object',
    properties: { name: { type: 'string' }, commit_id: { type: 'string' }, created_at: { type: 'string' } },
    required: ['name', 'commit_id'],
  },
  SandboxVolumeSpec: {
    type: 'object',
    properties: {
      volume: { type: 'string', description: 'Volume name or id.' },
      read_only: { type: 'boolean', default: false },
      subdir: { type: 'string', description: 'Mount only this directory of the volume; created if missing. "/" or empty = the whole volume.' },
      ref: { type: 'string', description: 'Read-only mounts only: a tag or commit id to serve instead of the head. The mount stays at that commit across stop, start and resume.' },
      exclusive: { type: 'boolean', default: false, description: 'Preview, off unless enabled for the organization; with or without root_volume. Mount the volume as its one writer: the create is refused while the volume has any other mount (409 volume_in_use) and every later mount of it is refused while this one lives; its commits only move the head forward, never merge; a start waits for the last session\'s writes; a fork of a root_volume sandbox mounts a copy of it, and a sandbox without one is never snapshotted, cloned, forked, migrated or restored from a memory image (409 exclusive_volume). Read/write, the whole volume (no subdir, no ref). Map form only.' },
      delete_with_sandbox: { type: 'boolean', default: false, description: 'With exclusive only: the volume belongs to this sandbox and is deleted when the sandbox is.' },
      required: { type: 'boolean', default: true, description: 'false: the mount never fails the create (or attach). When it cannot be prepared or attached (a sub_path image still being derived or failing, the folder too large, the volume busy, flushing, missing or in another region, the host or guest refusing it), the sandbox boots without it and the mount is held: state "pending" (retried automatically with backoff, 2 s doubling to 5 min) or "failed" (retried when the volume\'s head or the size cap changes), with `code`, `error` and, for sub_path_too_large, `bytes` and `max_bytes`. Nothing is left at the mount path until it is mounted. true (the default): any failure fails the request, as always. An exclusive mount is always required.' },
      share: { type: 'string', enum: ['node', 'private'], default: 'private', description: 'Accepted for compatibility and ignored: a Disk mount is always private (its own copy) and counts toward max_mounts_per_sandbox, "node" included; a Drive mount is always shared. share_effective says what runs.' }, share_fallback: { type: 'string', enum: ['refuse', 'private'], description: 'Accepted for compatibility and ignored.' },
    },
    required: ['volume'],
  },
  ApiError: {
    type: 'object',
    properties: {
      error: { type: 'string' },
      code: { type: 'string' },
      limit: { type: 'string', description: 'On a refusal of a limit: which one. Stable names: volumes, bytes, stored_bytes, mounts, total_mounts, tags, sub_path_bytes, file_bytes, transfer_bytes.' },
      max: { type: 'integer', description: 'On a refusal of a limit: the limit.' },
      used: { type: 'integer', description: 'On a refusal of a limit: what is held now, when known.' },
      requested: { type: 'integer', description: 'On a refusal of a limit: what the call would add, when known.' },
      max_without_max_stored_bytes: { type: 'integer', description: 'On a stored_bytes refusal of a never_expire volume whose retention.max_stored_bytes holds its budget down, when the budget without that value takes the refused write: that budget, which a PATCH that removes the value gives (a PATCH that raises it goes at most to limits.vol_never_expire_stored_bytes). Absent when no PATCH of the value lets the write pass.' },
      reason: { type: 'string', description: 'A finer reason under a code older clients already handle. With commit_failed: commit_pending (pull_pending) means nothing failed, the commit (pull) is still running; POST again with command_id or command_ids to keep waiting.' },
    },
    required: ['error', 'code'],
  },
  VolumeLimitsOfVolume: {
    type: 'object',
    description: 'The limits of one volume. sub_path_max_bytes is the most the file API puts into a folder a sandbox mounts by sub_path: a write that would take a mounted folder past it is refused 422 sub_path_too_large. A folder past it still mounts.',
    properties: {
      size_bytes: { type: 'integer', description: 'The filesystem size. A write past it: 403 quota_exceeded, limit "bytes".' },
      stored_bytes: { type: 'integer', description: 'Object-storage budget, history and pending uploads included: size_bytes x vol.stored_bytes_factor; for a volume whose retention is never_expire, the larger of limits.vol_never_expire_stored_bytes and size_bytes x vol.stored_bytes_factor, or its max_stored_bytes when that is smaller. Past it, a file API change and an upload plan: 403 quota_exceeded, limit "stored_bytes".' },
      sub_path_max_bytes: { type: 'integer', description: 'The folder cap: the sum of file sizes the file API puts into a folder a sandbox mounts by sub_path. A larger folder still mounts.' },
      max_file_bytes: { type: 'integer', description: 'One file, at most. Past it an upload plan answers 413 file_too_large.' },
      single_put_max_bytes: { type: 'integer', description: 'One PUT files/content body, at most (413 payload_too_large); larger files use the upload protocol.' },
    },
    required: ['size_bytes', 'stored_bytes', 'sub_path_max_bytes', 'max_file_bytes', 'single_put_max_bytes'],
  },
  VolumeTransfer: {
    type: 'object',
    description: 'Request bytes on the /v1 file API in the control-plane process that answered (scope "process"; counters start at "since"). Writes are admitted against max_inflight_bytes before their body is read; past it 429 transfer_limit_exceeded with Retry-After: 1.',
    properties: {
      scope: { type: 'string', enum: ['process'] }, since: { type: 'string' },
      max_inflight_bytes: { type: ['integer', 'null'], description: 'null = no cap.' },
      inflight_bytes: { type: 'integer' }, inflight_requests: { type: 'integer' },
      bytes_in: { type: 'integer', description: 'Body bytes of writes and upload blocks received.' },
      bytes_out: { type: 'integer', description: 'Declared bytes of file reads sent.' },
      requests: { type: 'integer' }, refused: { type: 'integer' },
      max_inflight_bytes_per_volume: { type: ['integer', 'null'], description: 'Organization view only: the per-volume cap.' },
    },
    required: ['scope', 'since', 'max_inflight_bytes', 'inflight_bytes', 'inflight_requests', 'bytes_in', 'bytes_out', 'requests', 'refused'],
  },
  VolumeDetail: {
    allOf: [ref('Volume'), {
      type: 'object',
      properties: {
        limits: ref('VolumeLimitsOfVolume'),
        branch: {
          type: ['object', 'null'],
          description: 'Where a shared volume sits among its branches: how many volumes it was branched through (0: an original), and the depth at which it can no longer be branched. null: no such limit, or not known right now.',
          properties: { depth: { type: 'integer' }, max_depth: { type: 'integer' } },
          required: ['depth', 'max_depth'],
        },
        usage: {
          type: 'object',
          properties: {
            logical_bytes: { type: 'integer' }, free_bytes: { type: 'integer', description: 'size_bytes - logical_bytes; the filesystem keeps some of it for metadata.' },
            stored_bytes: { type: 'integer', description: 'Estimate against limits.stored_bytes: the last sweep plus uploads since plus open reservations. A format conversion shows at the next block sweep, which measures its packs and drops the blocks they replace; until then this reads as before the conversion. A branch counts only what it adds: what it shares is counted on the volume it was branched from.' },
            file_count: { type: 'integer' },
            scan: { type: 'object', description: 'Only with include=usage: counted from the files. used_bytes and file_count are null with too_large past 20,000 entries on a Drive.', properties: { used_bytes: { type: ['integer', 'null'] }, file_count: { type: ['integer', 'null'] }, last_change_at: { type: ['string', 'null'] }, too_large: { type: 'boolean' } } },
          },
          required: ['logical_bytes', 'free_bytes', 'stored_bytes', 'file_count'],
        },
        conversion: { allOf: [ref('VolumeConvertRun')], description: 'Only with include=conversion: the latest conversion between a Disk and a Drive (state "none" if there was none), and the volume\'s type now.' },
        s3_config: { type: 'object', description: 'Only with include=s3_config: the volume\'s settings as an S3 bucket ({} when none are set).' },
        folders: {
          type: 'array',
          description: 'Folders sandboxes mount by sub_path (a live mount, or a derived image used within 7 days), with the size their newest derived image counted. bytes null: never derived yet.',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' }, bytes: { type: ['integer', 'null'] }, commit_id: { type: ['string', 'null'] }, measured_at: { type: ['string', 'null'] },
              max_bytes: { type: 'integer' }, mountable: { type: ['boolean', 'null'] },
            },
            required: ['path', 'bytes', 'max_bytes', 'mountable'],
          },
        },
        transfer: ref('VolumeTransfer'),
      },
      required: ['limits', 'usage', 'folders', 'transfer'],
    }],
  },
  VolumeFolderUsage: {
    type: 'object',
    description: 'A folder\'s size at one commit, summed as a sub_path mount counts it (the sizes of its regular files), against the folder-mount cap.',
    properties: {
      path: { type: 'string' }, commit_id: { type: 'string' },
      type: { type: ['string', 'null'], enum: ['dir', 'file', null], description: 'null: nothing at the path (a sub_path mount of it starts empty).' },
      bytes: { type: 'integer', description: 'A lower bound when complete is false.' }, files: { type: 'integer' }, dirs: { type: 'integer' },
      complete: { type: 'boolean' },
      stopped: { type: ['string', 'null'], enum: ['cap', 'entries', null], description: 'Why the walk ended early: past the cap, or past 200,000 entries.' },
      sub_path_max_bytes: { type: 'integer' },
      mountable: { type: ['boolean', 'null'], description: 'Whether a sub_path mount of this folder fits; null when the walk ended at the entry budget under the cap.' },
    },
    required: ['path', 'commit_id', 'type', 'bytes', 'files', 'dirs', 'complete', 'stopped', 'sub_path_max_bytes', 'mountable'],
  },
  TemplatePreparationReady: {
    type: 'object',
    description: 'The exact CAS template is resident in the requested public region. No VM is started.',
    properties: {
      template_id: { type: 'string' },
      region: { type: 'string' },
      state: { type: 'string', enum: ['ready'] },
      status: { type: 'string', enum: ['ready'] },
    },
    required: ['template_id', 'region', 'state', 'status'],
  },
  TemplatePreparationPending: {
    type: 'object',
    description: 'Not ready. Poll prepare after retry_after_ms; queued never means resident.',
    properties: {
      template_id: { type: 'string' },
      region: { type: 'string' },
      state: { type: 'string', enum: ['absent', 'replicating', 'failed'] },
      status: { type: 'string', enum: ['queued', 'copying', 'cooling_down'] },
      retry_after_ms: { type: 'integer', minimum: 1 },
    },
    required: ['template_id', 'region', 'state', 'status', 'retry_after_ms'],
  },
  TemplateMaterialization: {
    type: 'object',
    properties: {
      template_id: { type: 'string' },
      status: { type: 'string', enum: ['ready', 'in_progress', 'failed', 'unavailable'] },
      queued: { type: 'integer', minimum: 0, maximum: 1 },
      host_id: { type: 'string' },
      command_id: { type: 'string' },
      error: { type: 'string' },
      code: { type: 'string' },
    },
    required: ['template_id', 'status', 'queued'],
  },
  Identity: {
    type: 'object',
    properties: {
      orgId: { type: 'string' },
      role: { type: 'string', enum: ['admin', 'org'] },
      userId: { type: 'string' },
      orgRole: { type: 'string', enum: ['owner', 'admin', 'member'] },
      create_region: { type: 'string', description: 'The region a sandbox create that names no region and no template lands in for this caller (the organization\'s default template\'s region, else the region of the API host that answered). Left out when not known, or when such a create would be refused.' },
      browser_create_region: { type: 'string', description: 'The region a browser create that names no region lands in for this caller: the organization\'s default browser region. Left out when the organization has none it may use.' },
      image_create_region: { type: 'string', description: 'The region a sandbox create from an `image` lands in for this caller while the organization\'s image creates follow its placement (the region of its own default template): a create that names no region, no template and no other field that places it (volumes, a parent, a pool, a runtime, a runner, a worker, GPUs), sent without an Idempotency-Key. Left out when not known, or when such a create lands on the control plane that receives it.' },
    },
    required: ['orgId', 'role'],
  },
  Health: {
    type: 'object',
    properties: {
      status: { type: 'string' },
      ts: { type: 'string' },
      version: { type: 'string', description: 'The build this process runs, as `git:<sha>`.' },
      commit: { type: ['string', 'null'], description: 'The git commit of that build; null when not a git build.' },
    },
    required: ['status', 'ts'],
  },
  SandboxCloneResult: {
    type: 'object',
    properties: {
      id: { type: 'string' }, cloned_from: { type: 'string' }, snapshot_id: { type: 'string' },
      state: { type: 'string', enum: ['resuming'] },
    },
    required: ['id', 'cloned_from', 'snapshot_id', 'state'],
  },
  SandboxForkResult: {
    type: 'object',
    properties: {
      id: { type: 'string' }, forked_from: { type: 'string' }, snapshot_id: { type: 'string' },
      state: { type: 'string', enum: ['resuming'] }, snapshot_size_bytes: { type: 'integer', minimum: 0 },
      snapshot_took_ms: { type: 'integer', minimum: 0 },
    },
    required: ['id', 'forked_from', 'snapshot_id', 'state'],
  },
  // Org secrets. NOTE what is absent and must stay absent: there is no `value`
  // field on any response schema here, and no `placeholder` on Binding. The
  // value is never returned by any endpoint, to any caller, at any privilege —
  // and this spec is what SDK codegen reads, so a field added here would mint a
  // client that expects one.
  Secret: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      name: { type: 'string', description: 'Org-unique, lowercase: ^[a-z][a-z0-9_-]{0,63}$' },
      description: { type: ['string', 'null'] },
      current_gen: { type: 'integer', description: 'Version counter. Bumped by a rotation AND by any allow/headers/on_echo edit.' },
      allow: {
        type: 'array', items: { type: 'string' }, maxItems: 32,
        description: 'EXACT destination hostnames. Wildcards (*.example.com) are rejected.',
      },
      headers: {
        type: 'array', items: { type: 'string' }, maxItems: 16,
        description: 'Request header names the proxy may write the value into. Framing headers are rejected.',
      },
      on_echo: { type: 'string', enum: ['block', 'redact'] },
      mode: {
        type: 'string', enum: ['header', 'placeholder'],
        description: 'header: the egress proxy writes the stored value into one of `headers`; the sandbox holds nothing. '
          + 'placeholder: the sandbox env holds a placeholder (pt_secret_…) under the binding name and the proxy swaps it, '
          + 'in place, inside the header the client put it in (Basic auth included), on `allow` hosts over HTTPS. Fixed at create.',
      },
      created_at: { type: 'string' },
      created_by: { type: ['string', 'null'] },
      last_used_at: { type: ['string', 'null'] },
    },
    required: ['id', 'name', 'current_gen', 'allow', 'headers', 'on_echo', 'created_at'],
  },
  SecretBinding: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      sandbox_id: { type: 'string' },
      secret_id: { type: 'string' },
      alias: { type: 'string', description: 'Identity key for the binding: ^[A-Za-z_][A-Za-z0-9_-]{0,63}$. NOT exported into the guest environment — nothing of this name exists inside the sandbox.' },
      env_name: { type: 'string', description: 'The pre-`alias` spelling of the SAME field, always equal to it. Both are returned permanently; both are accepted on input, and two that disagree are a 400.' },
      header: { type: ['string', 'null'], description: 'Request header this binding lands in. null until the derive has placed it.' },
      created_at: { type: 'string' },
      revoked_at: { type: ['string', 'null'] },
    },
    required: ['id', 'sandbox_id', 'secret_id', 'alias', 'env_name', 'created_at'],
  },
  // One requested attachment, as POST /v1/sandboxes and PUT /:id/secrets take
  // it. A bare string is the common case and reads as a secret id OR a secret
  // name; the object form exists for the two things that cannot be defaulted —
  // a second key for the same secret, and an explicit header when two secrets
  // compete for one header on one host.
  SecretAttach: {
    oneOf: [
      { type: 'string', description: 'Secret id (sec_…) or name. The alias defaults to the secret’s name.' },
      {
        type: 'object',
        properties: {
          secret: { type: 'string', description: 'Secret id (sec_…) or name. `secret_id` and `name` are accepted spellings of this field.' },
          alias: { type: 'string', description: 'Key this binding is addressed by: ^[A-Za-z_][A-Za-z0-9_-]{0,63}$. Defaults to the secret’s own name. `env_name` is accepted as the older spelling. For a placeholder-mode secret this IS the env var the guest reads (default: the secret name in upper snake case).' },
          env: { type: 'string', description: 'Placeholder mode: the env var holding the placeholder, e.g. OPENAI_API_KEY. The same field as `alias`.' },
          header: { type: 'string', description: 'Which of the secret’s own headers[] the value is written into. A header outside that list is refused: the ciphertext does not authorize it.' },
        },
        required: ['secret'],
      },
    ],
  },
  // One credential attached to one sandbox. NOTE what is absent and must stay
  // absent: no value, no placeholder, not even a redaction marker standing in
  // for one. The whole surface exists to answer "can this box spend it, and is
  // it live" without handing anything spendable to the asker.
  AttachedSecret: {
    type: 'object',
    properties: {
      binding_id: { type: 'string' },
      secret_id: { type: 'string' },
      secret_name: { type: ['string', 'null'], description: 'null when the secret was deleted out from under the binding.' },
      alias: { type: 'string' },
      env_name: { type: 'string', description: 'Always equal to `alias`.' },
      hosts: { type: 'array', items: { type: 'string' }, description: 'EXACT hostnames this credential may be spent against.' },
      header: { type: ['string', 'null'], description: 'Header mode: the header the derive actually placed it in — the outcome, not the request. Placeholder mode: null.' },
      mode: { type: 'string', enum: ['header', 'placeholder'] },
      env: { type: 'string', description: 'Placeholder mode only: the env var holding the placeholder. Never the placeholder itself.' },
      headers: { type: 'array', items: { type: 'string' }, description: 'Placeholder mode only: the headers the placeholder may be swapped in.' },
      on_echo: { type: ['string', 'null'], enum: ['block', 'redact', null] },
      gen: { type: ['integer', 'null'] },
      state: {
        type: 'string', enum: ['armed', 'arming', 'unavailable'],
        description: 'armed = the host has it and the sandbox is running. arming = the protected datapath is still catching up. unavailable = waiting will not help because the secret, header placement, or host capability is invalid.',
      },
    },
    required: ['binding_id', 'secret_id', 'alias', 'env_name', 'hosts', 'state'],
  },
  SandboxSecrets: {
    type: 'object',
    description: 'What one sandbox may spend, and whether the datapath is carrying it. Descriptors only — no value and no placeholder cross this boundary.',
    properties: {
      sandbox_id: { type: 'string' },
      epoch: { type: 'integer', description: 'Configuration version the control plane wants the host to carry.' },
      leased_epoch: { type: 'integer', description: 'What the host last leased. Behind `epoch` on a running sandbox means still arming.' },
      state: {
        type: 'string', enum: ['armed', 'arming', 'unavailable'],
        description: 'Worst case over `secrets[]`. Zero bindings is `armed`: the datapath carries exactly what it should, which is nothing.',
      },
      policy_blocked: {
        type: 'array', items: { type: 'string' },
        description: 'Compatibility field. Secret routing supports open, restricted, and custom network policies, so v2 normally returns an empty list.',
      },
      implied_egress: {
        type: 'object',
        description: 'The host-managed credential overlay. Nothing here is stored in the user-owned network policy.',
        properties: {
          network_mode: { type: 'string', enum: ['open', 'restricted'] },
          credential_hosts: { type: 'array', items: { type: 'string' }, description: 'Exact HTTPS destinations that may receive a credential.' },
          network_exceptions: { type: 'array', items: { type: 'string' }, description: 'Destinations added to reachability under restricted mode. Empty under open mode.' },
          domains: { type: 'array', items: { type: 'string' }, description: 'Compatibility alias for network_exceptions.' },
          rules: {
            type: 'object', additionalProperties: { type: 'array', items: { type: 'string' } },
            description: 'host → the header NAMES written on requests to it. Never the values.',
          },
          proxy: { type: 'boolean' },
        },
        required: ['domains', 'rules', 'proxy'],
      },
      secrets: { type: 'array', items: ref('AttachedSecret') },
    },
    required: ['sandbox_id', 'epoch', 'leased_epoch', 'state', 'implied_egress', 'secrets'],
  },
  // ── Platinum Browsers: cost guardrails (browsers/limits.ts, browsers/usage.ts) ──
  BrowserUsage: {
    type: 'object',
    description: 'An estimate of what the browser has used and cost since it was created. Running time, compute, disk and requests '
      + 'come from the same billed usage as GET /v1/sandboxes/{id}/usage; bytes from the egress meter, priced at the current '
      + 'per-GiB prices. Usage is metered about once a minute and egress settles every 10 minutes, so the newest minutes are missing.',
    properties: {
      estimate: { type: 'boolean', description: 'Always true: these numbers are an estimate, not the bill.' },
      since: { type: 'string', description: 'The browser\'s creation.' },
      running_seconds: { type: 'integer', description: 'Billed running time: vCPU-seconds over the sandbox\'s vCPUs.' },
      egress_bytes: { type: 'integer', description: 'Bytes the browser sent to the internet.' },
      residential_bytes: { type: 'integer', description: 'Bytes through the residential (managed) proxy, both directions. Billed on top of egress.' },
      estimated_cost_usd: { type: 'number', description: 'The sum of breakdown_usd.' },
      breakdown_usd: ref('BrowserCostBreakdown'),
      final: {
        type: 'boolean',
        description: 'Only for an organization with the browserAccounts grant. true once a deleted browser\'s usage no longer changes: 2 minutes or more '
          + 'after the delete, its compute closed out and its proxy meter quiet for a minute. A browser that is not deleted reads false. Bill a browser '
          + 'from the usage you read once this is true.',
      },
    },
    required: ['estimate', 'since', 'running_seconds', 'egress_bytes', 'residential_bytes', 'estimated_cost_usd', 'breakdown_usd'],
  },
  BrowserCostBreakdown: {
    type: 'object',
    description: 'Estimated dollars by what was used.',
    properties: {
      compute: { type: 'number', description: 'vCPU and RAM while running.' },
      storage: { type: 'number', description: 'Disk, when the installation bills storage.' },
      requests: { type: 'number' },
      egress: { type: 'number' },
      residential: { type: 'number' },
    },
    required: ['compute', 'storage', 'requests', 'egress', 'residential'],
  },
  BrowserLimits: {
    type: 'object',
    description: 'GET /v1/browsers/limits. The organization\'s running browsers against how many its resource pool fits, and how many more a create '
      + 'would place now, in this region. A browser is a sandbox of browser_size, so its limit is the pool every sandbox create is checked against.',
    properties: {
      running: { type: 'integer', description: 'Browsers whose sandbox runs now; the same count as the list\'s X-Total-Running header.' },
      max_running: { type: 'integer', description: 'Browsers the pool fits with nothing else running: the organization\'s ceiling, not a promise that the region has room for them.' },
      available: { type: 'integer', description: 'Browsers a create would place now: what the pool has room for beside everything the organization runs '
        + '(its sandboxes included), and no more than the region\'s machines can take, each browser whole on one machine. 0 while no machine has room '
        + 'for one browser, however much room the pool or the region has in total.' },
      browser_size: ref('BrowserSize'),
      pool: ref('BrowserPoolUse'),
      default_idle_timeout_minutes: { type: 'integer', description: 'The idle_timeout_minutes a create that names none gets: the organization\'s default, 0 = never.' },
      default_platform: { allOf: [ref('BrowserPlatform')], description: 'The platform a new browser\'s fingerprint presents when its create names no fingerprint.platform and its profile is pinned to none.' },
      max_duration_minutes_max: { type: 'integer', description: 'The largest max_duration_minutes a create takes.' },
      prices: ref('BrowserPrices'),
    },
    required: ['running', 'max_running', 'available', 'browser_size', 'pool', 'default_idle_timeout_minutes', 'default_platform', 'max_duration_minutes_max', 'prices'],
  },
  BrowserPrices: {
    type: 'object',
    description: 'What a browser bills at now, in US dollars, read from the live pricing configuration.',
    properties: {
      residential_gib_usd: { type: 'number', description: 'Per GiB through the residential (managed) proxy, counted in both directions. Charged on top of egress.' },
      egress_gib_usd: { type: 'number', description: 'Per GiB the browser sends to the internet.' },
      running_hour_usd: { type: 'number', description: 'One running browser of browser_size for an hour, as billing charges it now: its vCPUs and memory, and its disk while disk storage is billed. Billed per second. A paused browser bills at most its disk.' },
    },
    required: ['residential_gib_usd', 'egress_gib_usd', 'running_hour_usd'],
  },
  BrowserSize: {
    type: 'object',
    description: 'The sandbox every browser runs in.',
    properties: { cpu: { type: 'integer' }, ram_mb: { type: 'integer' }, disk_gb: { type: 'integer' } },
    required: ['cpu', 'ram_mb', 'disk_gb'],
  },
  BrowserPoolUse: {
    type: 'object',
    description: 'Allocated (used) against the pool (cap), counting every running or starting sandbox of the organization.',
    properties: { cpu: ref('BrowserPoolResource'), ram_mb: ref('BrowserPoolResource'), disk_gb: ref('BrowserPoolResource') },
    required: ['cpu', 'ram_mb', 'disk_gb'],
  },
  BrowserPoolResource: {
    type: 'object',
    properties: { used: { type: 'integer' }, cap: { type: 'integer' } },
    required: ['used', 'cap'],
  },
  // apps/github.ts repoAccess.
  AppSource: {
    description: 'What an app is made from.',
    oneOf: [
      { type: 'object', properties: { kind: { type: 'string', enum: ['image'] }, image: { type: 'string', description: 'With a tag other than `latest`, or a digest.' },
        username: { type: 'string', minLength: 1, maxLength: 256, description: 'For a registry that asks for a login, with `token`.' },
        token: { type: ['string', 'null'], minLength: 1, maxLength: 4096, description: 'The password or access token that goes with it. It is never shown again. Not sent, the stored login is kept while the image stays in the same repository; null removes it.' },
      }, required: ['kind', 'image'] },
      { type: 'object', description: 'An uploaded folder, built from its Dockerfile, or without one by what is in it.', properties: {
        kind: { type: 'string', enum: ['source'] }, context_s3_key: { type: 'string', description: 'From POST /v1/templates/from-build/presign, of this organization.' },
        dockerfile: { type: 'string', minLength: 1, maxLength: 256 },
      }, required: ['kind', 'context_s3_key'] },
      { type: 'object', description: 'A git repository, built in the same way.', properties: {
        kind: { type: 'string', enum: ['git'] }, repo: { type: 'string', maxLength: 512, description: 'Its http(s) address, with no user, password, query or fragment in it.' },
        ref: { type: 'string', minLength: 1, maxLength: 200, description: 'A branch, or a tag. Its default branch when it is not set.' }, subdir: { type: 'string', maxLength: 200, description: 'The folder in it that the app is in.' },
        dockerfile: { type: 'string', minLength: 1, maxLength: 256 },
        token: { type: ['string', 'null'], description: 'For a private repository. It is never shown again. Not sent, the stored one is kept while the repository stays the same; null removes it.' },
        connection_id: { type: 'string', minLength: 1, maxLength: 64, description: 'A stored connection of the organization to use in place of a token.' },
      }, required: ['kind', 'repo'] },
      { type: 'object', description: 'A static site: files that are served as they are, without a VM.', properties: {
        kind: { type: 'string', enum: ['static'] }, bundle_s3_key: { type: 'string', description: 'From POST /v1/apps/static/presign, of this organization.' },
        spa: { type: 'boolean', description: 'A path without a file, and without an extension, answers with index.html.' },
      }, required: ['kind', 'bundle_s3_key'] },
    ],
  },
  AppSourceView: {
    description: 'What an app is made from, as it is shown: of a token only whether there is one. Before the app is given a source: the kind `image` with an empty `image`.',
    oneOf: [
      { type: 'object', properties: { kind: { type: 'string', enum: ['image'] }, image: { type: 'string' }, username: { type: 'string', description: 'The user name its registry is given.' }, has_token: { type: 'boolean', enum: [true], description: 'Absent when no login is stored, and on a release.' } }, required: ['kind', 'image'] },
      { type: 'object', properties: { kind: { type: 'string', enum: ['source'] }, context_s3_key: { type: 'string' }, dockerfile: { type: 'string' } }, required: ['kind', 'context_s3_key'] },
      { type: 'object', properties: {
        kind: { type: 'string', enum: ['git'] }, repo: { type: 'string' }, ref: { type: 'string' }, subdir: { type: 'string' }, dockerfile: { type: 'string' }, connection_id: { type: 'string' }, has_token: { type: 'boolean' },
      }, required: ['kind', 'repo', 'has_token'] },
      { type: 'object', properties: { kind: { type: 'string', enum: ['static'] }, bundle_s3_key: { type: 'string' }, spa: { type: 'boolean' } }, required: ['kind', 'bundle_s3_key'] },
    ],
  },
  // api/apps.ts appView.
  AppInfo: {
    type: 'object',
    properties: {
      id: { type: 'string' }, orgId: { type: 'string' },
      slug: { type: 'string', description: 'Its name in its URL.' },
      name: { type: ['string', 'null'] },
      url: { type: 'string', description: 'It stays the same over all releases. Empty for an app without an address, and where this API serves no apps domain.' },
      state: { type: 'string', enum: ['created', 'deploying', 'running', 'sleeping', 'degraded', 'stopped', 'failed'], description: '`created`: nothing was deployed yet. `degraded`: not all of it that should serve does. `failed`: none of its releases ever served, and the newest failed.' },
      health: { type: 'string', enum: ['healthy', 'unhealthy', 'sleeping', 'unknown'], description: 'What its health check said last.' },
      source: ref('AppSourceView'),
      port: { type: 'integer', description: 'Where it listens for HTTP. One that has neither an address nor a port has a number here too, which nobody asks.' },
      healthPath: { type: ['string', 'null'], description: 'null: it is not asked over HTTP.' }, health_allow_auth: { type: 'boolean' },
      health_cmd: { type: ['array', 'null'], items: { type: 'string' }, description: 'The command that says whether it is well, in place of its health path. With neither: it is well while its program runs.' },
      ports: { type: 'object', additionalProperties: { type: 'integer' }, description: 'The ports it answers on beside `port`, by name.' },
      port_urls: { type: 'object', additionalProperties: { type: 'string' }, description: 'The URL of each of them. Empty where it has none.' },
      release_cmd: { type: ['array', 'null'], items: { type: 'string' } }, start_cmd: { type: ['array', 'null'], items: { type: 'string' } },
      runtime_env: APP_ENV, build_env: APP_ENV,
      buildEnv: { type: 'object', additionalProperties: { type: 'string' }, deprecated: true, description: 'The values of `build_env` that are not secret.' },
      cpu: { type: ['integer', 'null'], description: 'null: the usual size, as for the two after it.' }, ramMb: { type: ['integer', 'null'] }, diskGb: { type: ['integer', 'null'] },
      size: { type: ['object', 'null'], description: 'What each VM of its next release gets: its own cpu, ramMb and diskGb, and the platform\'s usual size for each of them that is null. Null for a static site, which has no VM.',
        properties: { cpu: { type: 'integer' }, ram_mb: { type: 'integer' }, disk_gb: { type: 'integer' } }, required: ['cpu', 'ram_mb', 'disk_gb'] },
      replicas: { type: 'integer', description: 'How many VMs it is to run on.' },
      region: { type: ['string', 'null'] },
      volumes: { type: 'object', description: 'By the path in the app.', additionalProperties: { type: 'object', properties: {
        volume: { type: 'string', description: 'Its id.' }, read_only: { type: 'boolean' }, subdir: { type: 'string' },
      }, required: ['volume'] } },
      access_mode: { type: 'string', enum: ['public', 'password', 'token', 'none'], description: '`none`: it has no address.' },
      has_access_secret: { type: 'boolean', description: 'A password or a token is stored.' },
      auto_deploy: { type: 'boolean', description: 'A push deploys it now: that is turned on, and not paused.' },
      auto_deploy_paused_by: { type: ['string', 'null'], description: '`rollback`: a rollback paused it, until the next deploy by hand.' },
      watch_paths: { type: 'array', items: { type: 'string' }, description: 'The folders and files of its repository that a push has to touch to be deployed. Empty: every push is.' },
      deploy_hook: { type: ['object', 'null'], description: 'Whether the app has a deploy hook. Its address is shown once, when it is made.', properties: { created_at: { type: 'string', format: 'date-time' } }, required: ['created_at'] },
      sleep_after_minutes: { type: ['integer', 'null'], description: 'null: it is always on.' },
      stopped_at: { type: ['string', 'null'], format: 'date-time', description: 'Since when it is stopped by hand.' },
      currentDeploymentId: { type: ['string', 'null'], description: 'The release that serves.' }, currentSandboxId: { type: ['string', 'null'], description: 'A VM of it.' },
      createdAt: { type: 'string', format: 'date-time' }, createdBy: { type: ['string', 'null'] }, updatedAt: { type: 'string', format: 'date-time' }, deletedAt: { type: ['string', 'null'], format: 'date-time' },
    },
    required: ['id', 'orgId', 'slug', 'name', 'url', 'state', 'health', 'source', 'port', 'healthPath', 'health_allow_auth', 'health_cmd', 'ports', 'port_urls', 'release_cmd', 'start_cmd', 'runtime_env', 'build_env', 'buildEnv',
      'cpu', 'ramMb', 'diskGb', 'size', 'replicas', 'region', 'volumes', 'access_mode', 'has_access_secret', 'auto_deploy', 'auto_deploy_paused_by', 'watch_paths', 'deploy_hook', 'sleep_after_minutes', 'stopped_at',
      'currentDeploymentId', 'currentSandboxId', 'createdAt', 'createdBy', 'updatedAt', 'deletedAt'],
  },
  // apps/deploys.ts deploymentRef.
  AppDeploymentRef: {
    type: 'object',
    description: 'A release that was queued.',
    properties: {
      id: { type: 'string' }, seq: { type: 'integer', description: 'Its number: 1, 2, 3 and so on.' },
      status: { type: 'string', enum: ['queued', 'building', 'booting', 'checking', 'live', 'superseded', 'failed', 'cancelled'] },
      error: { type: ['string', 'null'], description: 'Only of one that was waited for: why it did not go live.' },
      release_cmd_may_have_run: { type: 'boolean', enum: [true], description: 'It ended without going live after its release command was sent, which may have run.' },
    },
    required: ['id', 'seq', 'status'],
  },
  // apps/deploys.ts deploymentView.
  AppDeployment: {
    type: 'object',
    description: 'One release of an app.',
    properties: {
      id: { type: 'string' }, appId: { type: 'string' }, orgId: { type: 'string' },
      seq: { type: 'integer', description: 'Its number: 1, 2, 3 and so on.' },
      status: { type: 'string', enum: ['queued', 'building', 'booting', 'checking', 'live', 'superseded', 'failed', 'cancelled'], description: '`superseded`: it served, and another took its place; or another was queued before it began.' },
      source: ref('AppSourceView'),
      env_snapshot: { ...APP_ENV, description: 'The variables that it runs with.' },
      trigger: { type: 'string', enum: ['create', 'manual', 'push', 'env', 'rollback', 'hook'], description: 'What queued it: the new app, a deploy by hand, a push, a change of the app, a rollback, or its deploy hook.' },
      commit: { type: ['object', 'null'], description: 'Of a git repository.', properties: {
        sha: { type: 'string' }, branch: { type: ['string', 'null'] }, message: { type: ['string', 'null'] }, author: { type: ['string', 'null'] },
      }, required: ['sha', 'branch', 'message', 'author'] },
      rollback_of: { type: ['string', 'null'], description: 'The release that it brings back.' },
      steps: { type: 'array', description: 'In the order they are taken.', items: { type: 'object', properties: {
        name: { type: 'string', enum: ['build', 'release', 'boot', 'health', 'switch'], description: '`release`: its release command is run. `switch`: visitors are sent to it.' },
        status: { type: 'string', enum: ['pending', 'running', 'done', 'failed', 'skipped'] },
        started_at: { type: ['string', 'null'], format: 'date-time' }, finished_at: { type: ['string', 'null'], format: 'date-time' },
      }, required: ['name', 'status', 'started_at', 'finished_at'] } },
      error: { type: ['object', 'null'], description: 'Why it did not go live.', properties: {
        code: { type: 'string', enum: ['build_failed', 'release_failed', 'boot_failed', 'health_failed', 'quota', 'cancelled', 'internal'] },
        step: { type: ['string', 'null'], enum: ['build', 'release', 'boot', 'health', 'switch', null], description: 'Where it failed.' },
        message: { type: 'string' }, hint: { type: ['string', 'null'], description: 'What can be done about it.' },
        listens_on: { type: 'integer', description: 'The port the app listens on in place of the one it is set to, when its health check failed for that.' },
      }, required: ['code', 'step', 'message', 'hint'] },
      errorMessage: { type: ['string', 'null'] },
      release_cmd_may_have_run: { type: 'boolean', enum: [true], description: 'It ended without going live after its release command was sent, which may have run.' },
      can_rollback: { type: 'boolean', description: 'It served once, and what it is made of is still kept.' },
      templateId: { type: ['string', 'null'] }, sandboxId: { type: ['string', 'null'] },
      createdAt: { type: 'string', format: 'date-time' }, createdBy: { type: ['string', 'null'] },
      started_at: { type: ['string', 'null'], format: 'date-time' }, finished_at: { type: ['string', 'null'], format: 'date-time' },
      duration_ms: { type: ['integer', 'null'], description: 'Until now for one that is under way. null: it has not begun.' },
    },
    required: ['id', 'appId', 'orgId', 'seq', 'status', 'source', 'env_snapshot', 'trigger', 'commit', 'rollback_of', 'steps', 'error', 'errorMessage', 'can_rollback', 'templateId', 'sandboxId',
      'createdAt', 'createdBy', 'started_at', 'finished_at', 'duration_ms'],
  },
  AppDeploymentEnd: {
    description: 'A release that was waited for: `status` is `live`, or how it ended, or how far it had come after 20 minutes.',
    allOf: [ref('AppDeploymentRef'), { type: 'object', properties: {
      deployment: ref('AppDeploymentRef'), rolled_back_to: { type: 'integer', description: 'Of a rollback: the number of the release that it brings back.' },
    }, required: ['deployment'] }],
  },
  AppMutation: {
    allOf: [ref('AppInfo'), { type: 'object', properties: {
      deployment: { ...ref('AppDeploymentRef'), description: 'The release that this queued. Absent when there is none.' },
      redeploy_queued: { type: 'boolean', description: 'Of a change: it queued a release.' },
      redeployed: { type: 'boolean', enum: [true], description: 'Of a change with `wait_for_state=live`: its release ended, and `deployment` says how.' },
    } }],
  },
  // api/appProjects.ts view.
  AppProject: {
    type: 'object',
    description: 'A project that groups apps.',
    properties: {
      id: { type: 'string' }, name: { type: 'string' }, created_at: { type: 'string', format: 'date-time' }, created_by: { type: ['string', 'null'] }, updated_at: { type: 'string', format: 'date-time' },
    },
    required: ['id', 'name', 'created_at', 'created_by', 'updated_at'],
  },
  // apps/templates.ts templateView.
  AppTemplate: {
    type: 'object',
    description: 'A program that is ready to run as an app.',
    properties: {
      id: { type: 'string' }, name: { type: 'string' }, about: { type: 'string', description: 'What it is, in a line.' }, docs: { type: 'string', description: 'The address of its own documentation.' },
      image: { type: 'string' }, port: { type: 'integer' }, health_path: { type: 'string' }, cpu: { type: 'integer' }, ram_mb: { type: 'integer' },
      sleep_after_minutes: { type: 'integer', description: '0: it is always on.' }, access_mode: { type: 'string', enum: ['public', 'password', 'token', 'none'] },
      asks: { type: 'array', description: 'The variables that `env` of a deploy has to give.', items: { type: 'object', properties: { key: { type: 'string' }, ask: { type: 'string', description: 'What it is for.' } }, required: ['key', 'ask'] } },
      note: { type: ['string', 'null'], description: 'What to know before it is used.' },
    },
    required: ['id', 'name', 'about', 'docs', 'image', 'port', 'health_path', 'cpu', 'ram_mb', 'sleep_after_minutes', 'access_mode', 'asks', 'note'],
  },
  // api/apps.ts domainView.
  AppCustomDomain: {
    type: 'object',
    description: 'A hostname of yours that serves an app once it is verified.',
    properties: {
      id: { type: 'string' }, app_id: { type: 'string' }, hostname: { type: 'string' },
      status: { type: 'string', enum: ['pending', 'verified', 'active', 'suspended'], description: '`pending`: set its DNS records, then verify it. `verified` and `active`: it serves. `suspended`: it serves no more, as its DNS was wrong for days, or another app proved to have it.' },
      verified_at: { type: ['string', 'null'], format: 'date-time' }, created_at: { type: 'string', format: 'date-time' },
      checked_at: { type: ['string', 'null'], format: 'date-time', description: 'When its DNS was looked at last.' },
      failing_since: { type: ['string', 'null'], format: 'date-time', description: 'Since when its DNS is wrong; null while it is right.' },
      reason: { type: ['object', 'null'], description: 'What was wrong with it last.', properties: {
        code: { type: 'string', enum: ['txt_missing', 'dns_not_pointed', 'dns_timeout', 'claimed'] }, message: { type: ['string', 'null'] },
      }, required: ['code', 'message'] },
      redirect_to: { type: ['string', 'null'], description: 'The hostname of the app that its visitors are sent to. null: it serves the app itself.' },
      dns_instructions: { type: 'object', description: 'The records to set.', properties: {
        txt: { type: 'object', description: 'It proves that the hostname is yours.', properties: { type: { type: 'string', enum: ['TXT'] }, host: { type: 'string' }, value: { type: 'string' } }, required: ['type', 'host', 'value'] },
        cname: { type: 'object', description: 'It sends visitors to the app.', properties: { type: { type: 'string', enum: ['CNAME'] }, host: { type: 'string' }, target: { type: 'string' } }, required: ['type', 'host', 'target'] },
        is_apex: { type: 'boolean', description: 'It is a domain itself, such as example.com. Most DNS providers let that have no CNAME.' },
        apex_note: { type: ['string', 'null'], description: 'What to do in place of that.' },
      }, required: ['txt', 'cname', 'is_apex', 'apex_note'] },
    },
    required: ['id', 'app_id', 'hostname', 'status', 'verified_at', 'created_at', 'checked_at', 'failing_since', 'reason', 'redirect_to', 'dns_instructions'],
  },
  // api/apps.ts maskConnection.
  GitConnection: {
    type: 'object',
    description: 'A way to read private repositories, for all apps of the organization. What it signs in with is never shown.',
    properties: {
      id: { type: 'string', description: 'The `connection_id` of an app\'s source.' }, provider: { type: 'string', enum: ['github'] },
      kind: { type: 'string', enum: ['pat', 'github_app_installation'], description: '`pat`: an access token that somebody gave. `github_app_installation`: the GitHub App, installed there.' },
      name: { type: ['string', 'null'] }, account_login: { type: ['string', 'null'], description: 'The account on GitHub that it is of.' },
      installation_id: { type: ['integer', 'null'] }, created_at: { type: 'string', format: 'date-time' },
    },
    required: ['id', 'provider', 'kind', 'name', 'account_login', 'installation_id', 'created_at'],
  },
  AppGithubAccess: {
    type: 'object',
    description: 'What the app\'s connection allows for its repository on GitHub. `unknown`: GitHub did not say, just now. An answer is reused for a minute.',
    properties: {
      pushes: { ...ref('GithubAllowed'), description: 'The GitHub App is set up to send the repository\'s pushes here. Whether its webhook is active, GitHub does not say.' },
      commit_statuses: { ...ref('GithubAllowed'), description: 'The GitHub App may set statuses on the repository\'s commits.' },
      pull_requests: { ...ref('GithubAllowed'), description: 'The GitHub App is set up to send the repository\'s pull requests here, and may comment on them.' },
      approve_url: { type: ['string', 'null'], description: 'Where an owner of the GitHub account can accept a permission that the GitHub App asks for and lacks for one of these; null when none is waiting.' },
    },
    required: ['pushes', 'commit_statuses', 'pull_requests', 'approve_url'],
  },
  GithubAllowed: { type: 'string', enum: ['yes', 'no', 'unknown'] },
  // api/appPreviews.ts.
  AppPreviews: {
    type: 'object',
    description: 'A preview is an app of its own for one pull request of the repository that an app is built from.',
    properties: {
      enabled: { type: 'boolean', description: 'Its pull requests get previews.' },
      paused_by: { type: ['string', 'null'], enum: ['moved', 'disconnected', null], description: 'Why they get none though previews were turned on. `moved`: the app is built from another repository, or through another connection, than it was then. `disconnected`: that connection was removed.' },
      runtime_env: { ...APP_ENV, description: 'What a preview is given, and nothing of the app\'s own. `PT_PREVIEW_PR` and `PT_PREVIEW_URL` come with it.' },
      build_env: { ...APP_ENV, description: 'The same, for its build.' },
      missing: { type: 'object', description: 'The variables of the app itself that its previews are not given, by name.', properties: {
        runtime_env: { type: 'array', items: { type: 'string' } }, build_env: { type: 'array', items: { type: 'string' } },
      }, required: ['runtime_env', 'build_env'] },
      estimate: { type: 'object', description: 'What one preview costs, at today\'s prices and the size that the app has.', properties: {
        cpu: { type: 'integer' }, ram_mb: { type: 'integer' }, disk_gb: { type: 'integer' },
        running_usd_per_hour: { type: 'number', description: 'While it is awake.' },
        asleep_usd_per_day: { type: 'number', description: 'Its disk only.' },
        build_usd_per_minute: { type: 'number', description: 'While its commit is built.' },
        note: { type: 'string', description: 'What these numbers do not say, to be shown with them.' },
      }, required: ['cpu', 'ram_mb', 'disk_gb', 'running_usd_per_hour', 'asleep_usd_per_day', 'build_usd_per_minute', 'note'] },
      limits: { type: 'object', properties: {
        at_once: { type: 'integer', description: 'The most previews of this app, while no other app of the organization has any. 0: it is too large to have one.' },
        organization_at_once: { type: 'integer', description: 'The most of all the organization\'s apps together.' },
        deploys_per_day: { type: 'integer', description: 'In 24 hours, of the organization.' },
        build_minutes_per_day: { type: 'integer', description: 'In 24 hours, of the organization. A build that is going on is not ended for it.' },
        minutes_per_build: { type: 'integer', description: 'A build that takes longer is ended.' },
        sleep_after_minutes: { type: 'integer', description: 'A preview that nobody visits sleeps after so long, whatever the app does.' },
        keep_days: { type: 'integer', description: 'One that nothing was deployed to for so long is deleted.' },
      }, required: ['at_once', 'organization_at_once', 'deploys_per_day', 'build_minutes_per_day', 'minutes_per_build', 'sleep_after_minutes', 'keep_days'] },
      total: { type: 'integer', description: 'How many pull requests there are to list.' },
      pull_requests: { type: 'array', maxItems: 200, items: ref('AppPullRequest'), description: 'Those that have a preview, then those that wait for one, in the order in which they start, then those that are held.' },
    },
    required: ['enabled', 'paused_by', 'runtime_env', 'build_env', 'missing', 'estimate', 'limits', 'total', 'pull_requests'],
  },
  AppPullRequest: {
    type: 'object',
    properties: {
      number: { type: 'integer' },
      url: { type: 'string', description: 'Its page on GitHub.' },
      title: { type: ['string', 'null'], description: 'As GitHub said last, as are its author, its branch and its newest commit. Null until it has.' },
      author: { type: ['string', 'null'] }, branch: { type: ['string', 'null'] }, sha: { type: ['string', 'null'] },
      updated_at: { type: ['string', 'null'], format: 'date-time', description: 'When GitHub last told of a change to it, or somebody last had it deployed.' },
      preview: { type: ['object', 'null'], description: 'The app that is its preview; its routes take the `id` as those of any app.', properties: {
        id: { type: 'string' }, slug: { type: 'string' }, url: { type: 'string' },
        port_urls: { type: 'object', additionalProperties: { type: 'string' }, description: 'The address of each further port it serves, by the name of the port. A preview has the ports that its app had when it was last deployed.' },
        state: { type: 'string', description: 'As an app\'s.' }, health: { type: 'string', description: 'As an app\'s.' },
        live_sha: { type: ['string', 'null'], description: 'The commit that its address serves; null before the first.' },
        deployment: { type: ['object', 'null'], additionalProperties: true, description: 'Its newest release, as `GET /v1/apps/{id}/deployments` lists it.' },
      }, required: ['id', 'slug', 'url', 'port_urls', 'state', 'health', 'live_sha', 'deployment'] },
      waits: { type: ['object', 'null'], description: 'Its newest commit is to be deployed, and waits.', properties: {
        code: { type: 'string', description: 'For what: a limit that is reached, its turn, the start of the app, or that the organization can spend.' },
        message: { type: 'string', description: 'The same in words, to be shown as it is.' },
        until: { type: ['string', 'null'], format: 'date-time', description: 'After this it waits no more: it needs a new push, or to be deployed by hand. Null for one that has a preview.' },
      }, required: ['code', 'message', 'until'] },
      held: { type: 'boolean', description: 'Its preview was deleted by hand, or for its age. The commit it had is not deployed again by itself: the next one is.' },
    },
    required: ['number', 'url', 'title', 'author', 'branch', 'sha', 'updated_at', 'preview', 'waits', 'held'],
  },
};

// The outbound policy a create's `network` and POST /v1/sandboxes/{id}/network take (api/network.ts NetworkInputZ,
// which also accepts the camelCase spellings). Lists hold at most 64 entries of at most 300 characters.
const egressList = (description: string): JSON => ({ type: 'array', maxItems: 64, items: { type: 'string', maxLength: 300 }, description });
const NetworkSpec: JSON = {
  type: 'object',
  properties: {
    allow_out: egressList('IP addresses, CIDR blocks, hostnames and `*.` wildcards to allow. A hostname allow needs deny_out ["0.0.0.0/0"].'),
    deny_out: egressList('IP addresses and CIDR blocks to block. "0.0.0.0/0" blocks everything allow_out does not name.'),
    rules: {
      type: 'object',
      description: 'Headers injected into requests to one host, keyed by hostname: {"api.example.com": [{"transform": {"headers": {"X-Tenant": "acme"}}}]}. At most 8 rules per host.',
      additionalProperties: {
        type: 'array', maxItems: 8,
        items: { type: 'object', properties: { transform: { type: 'object', properties: { headers: { type: 'object', additionalProperties: { type: 'string' } } } } } },
      },
    },
    residential_proxy: {
      description: 'Send web traffic (ports 80 and 443) out through a residential IP: true, or {country, state, city, asn, network, strict_target, bypass}. Needs bought credits (402 residential_proxy_requires_payment otherwise); refused with 503 residential_proxy_budget_exhausted while the platform\'s residential traffic for the month is at its limit. A state, city, ASN or the mobile pool that no residential provider of the deployment serves is refused with 400 residential_targeting_unsupported. '
        + 'A targeted exit is looked up through the sandbox\'s own session before anything is made or applied: an exit in another network than the asn is refused with 500 proxy_exit_asn_mismatch, and with strict_target one outside the state or city with 500 proxy_exit_outside_target; otherwise the answer carries residential_exit {ip, country, city, region, asn, in_target}.',
      oneOf: [
        { type: 'boolean' },
        {
          type: 'object', additionalProperties: false,
          properties: {
            country: { type: 'string', maxLength: 8 },
            state: { type: 'string', maxLength: 16, description: 'ISO 3166-2, e.g. US-CA.' },
            city: { type: 'string', maxLength: 200, description: 'City name; needs a country or a state.' },
            asn: { oneOf: [{ type: 'integer', minimum: 1, maximum: 4294967295 }, { type: 'string', maxLength: 16 }], description: 'Autonomous system number, e.g. 7922 or "AS7922".' },
            network: { type: 'string', enum: ['residential', 'mobile'], description: 'Exit pool; residential is the default.' },
            strict_target: { type: 'boolean', description: 'true: refuse an exit the lookup places outside the state or city. Needs a state or a city.' },
            bypass: { type: 'array', maxItems: 32, items: { type: 'string', maxLength: 300 } },
          },
        },
      ],
    },
  },
};
const syncMode: JSON = {
  type: 'string', deprecated: true,
  description: 'Deprecated: every value is accepted and ignored. It is how a Disk syncs, not the volume type. Every new Disk answers "drive": its mounts take in each new commit file by file, on their own, and keep both versions of a file two writers changed. An older Disk may answer "git" until it is converted. Naming sync_mode without a type still asks for type block (a Disk); with type sharedfs it is a 400.',
};
const allowInternetAccess: JSON = { type: 'boolean', description: 'false blocks every outbound connection: the same as network {"deny_out": ["0.0.0.0/0"]}.' };

// Curated create request — one canonical key per option (no dual aliases). The
// runtime CreateBody still accepts ram_mb+ramMb+env+envVars for compatibility.
const CreateRequest: JSON = {
  type: 'object',
  properties: {
    template: { type: 'string', description: 'Pre-built template name or id. Mutually exclusive with image.' },
    image: ImageSpec,
    name: { type: 'string' },
    parent_id: { type: 'string', description: 'A running sandbox of this organization to create this one under (404 if missing). Set once: a sandbox never moves to another parent. GET /v1/sandboxes/{id}/children lists them.' },
    network: { ...NetworkSpec, description: 'Outbound network policy, applied before the sandbox first boots.' },
    allow_internet_access: allowInternetAccess,
    region: { type: 'string' },
    pool: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,31}$', description: "Host pool to place on, e.g. 'fast'. 'general' = the general fleet only. Omitted = the general fleet, or the organization's default pool when one is set for it (an operator setting, with the pool's grant; a full default pool falls back to the general fleet). A dedicated pool must be enabled for the organization (403 pool_not_enabled). Region still applies within the pool." },
    pool_fallback: { type: 'string', enum: ['any', 'none'], default: 'any', description: "When `pool` has no room: 'any' places on the general fleet, 'none' fails with the no-capacity 503. Only valid with `pool`." },
    cpu: { type: 'integer', minimum: 1, maximum: 64, description: 'At most 16, or up to 64 (within your plan) with gpus.' },
    ram_mb: { type: 'integer', minimum: 128, maximum: 262144, description: 'At most 32768, or up to 65536 (within your plan) when the root disk is a volume (root_volume), or up to 262144 with gpus.' },
    disk_gb: { type: 'integer', minimum: 1, maximum: 1000, description: 'At most 100, or up to 1000 (within your plan) when the root disk is a volume (root_volume).' },
    scratch_gb: { type: 'integer', minimum: 0, maximum: 400, description: 'A scratch disk of this many GiB at /scratch: never saved or replicated, for caches, package stores, node_modules, build output, Docker and dev databases. Only with root_volume, and only where scratch disks are enabled for the organization. Billed by the bytes it holds. 0 or omitted: none.' },
    scratch_from: { type: 'string', description: 'A sandbox of this organization whose scratch disk this one starts as a copy of, when it is placed on the same host (preferred); empty otherwise. Needs scratch_gb.' },
    gpus: { type: 'integer', minimum: 0, maximum: 8, description: 'Whole GPUs attached to the sandbox. Only for organizations with GPU access (403 gpu_not_enabled otherwise); not generally available. Such a sandbox stops without its memory, and what needs a memory image (snapshot, restore, fork, clone) answers 409 gpu_unsupported. One with a root_volume can be forked and cloned: the copy gets its own GPUs.' },
    gpu_type: { type: 'string', maxLength: 32, description: 'Which model the GPUs are: a name such as h100, l40s, rtx-4090 or rtx-pro-4500, or a PCI vendor:device id such as 10de:2330 for one without a name or for one exact board. Only with gpus. Placed only where every GPU of the host is that model, at create and at every later start. 400 gpu_type_unavailable, naming the valid types, when no host has it; 503 capacity when they are all taken. Omitted: any model.' },
    env: { type: 'object', additionalProperties: { type: 'string' } },
    ssh_keys: { type: 'array', items: { type: 'string' } },
    language: { type: 'string', enum: ['python', 'bash', 'node', 'sh'] },
    auto_stop_minutes: { type: 'integer', minimum: 0 },
    auto_archive_days: { type: 'integer', minimum: 0 },
    auto_delete_days: { type: 'integer', minimum: 0 },
    auto_resume: { type: 'boolean', default: true, description: 'Whether an inbound request to an exposed port wakes the sandbox while it is stopped or archived. false = only POST /start or /resume brings it back.' },
    max_cost_usd: { type: 'number', exclusiveMinimum: 0, maximum: 1000000, description: "Spend cap for this sandbox over its life, in dollars. It covers the sandbox and every descendant (parent_id): when their spend together reaches it, every running sandbox in the tree is stopped, and start, resume and a create under it answer 402 sandbox_budget_exhausted (budget_sandbox_id names the capped sandbox) until the cap is raised or cleared with PATCH. Omitted = no cap. A fork or clone gets the same cap for its own spend." },
    backup_interval_min: { type: 'integer', minimum: 0, maximum: 43200, description: 'Automatic recovery-backup interval in minutes. 0 disables; omitted defaults to 60.' },
    ttl_seconds: { type: 'integer', minimum: 60, maximum: 86400, description: 'Hard lifetime: the sandbox is DELETED (not stopped) this many seconds after the create, whatever its state, and its billing ends. The response carries expires_at. PATCH /v1/sandboxes/{id} sets a new one. Omitted = no lifetime (3600 for a runner).' },
    runner: ref('RunnerSpec'),
    metadata: { type: 'object', additionalProperties: true, description: 'The key `runner` is reserved (set only on runner VMs) and dropped from a caller\'s metadata.' },
    expose: {
      type: 'array', maxItems: 8,
      items: {
        type: 'object',
        properties: {
          port: { type: 'integer', minimum: 1, maximum: 65535 },
          public: { type: 'boolean' },
          ttl_seconds: { type: 'integer' },
          protocol: { type: 'string', enum: ['http', 'tcp'], default: 'http', description: '`tcp` publishes a raw TCP port on its own public port; always public.' },
          proxy_protocol: { type: 'boolean', description: 'tcp only: prepend a PROXY v1 line with the client address.' },
          direct: { type: 'boolean', description: 'tcp only: also open the port on the host that runs the sandbox (see `direct_url`).' },
        },
        required: ['port'],
      },
    },
    // Attach org secrets BEFORE the sandbox boots. The egress each one needs
    // (its allowed hostnames, and the header the value lands in) is derived and
    // applied to the interface before first boot, so the box is never up with
    // the destination reachable and the credential absent. An entry that cannot
    // be resolved fails the create rather than producing a sandbox that cannot
    // spend what it was created with. Requires `secrets:use`, exactly as
    // POST /v1/secrets/bindings does.
    volumes: {
      type: 'object',
      description: 'Volume mounts keyed by absolute guest path, e.g. {"/data": {"volume": "data"}}. At most 8; paths must not nest. The legacy array [{volume_id, mount_path, subpath, mode}] is also accepted.',
      additionalProperties: ref('SandboxVolumeSpec'),
    },
    secrets: {
      type: 'array', maxItems: 16, items: ref('SecretAttach'),
      description: 'Org secrets this sandbox may spend. Nothing lands in the guest: no env var, no file, no placeholder. Read back with GET /v1/sandboxes/{id}/secrets.',
    },
  },
};

// ── request bodies, keyed "METHOD path" ──
// on_behalf_of and message on a block volume's write, upload, copy, move,
// removal, new folder or restore (vol/validate.ts): stored on the commit,
// returned by history. A shared volume refuses them (422 sharedfs_unsupported).
const onBehalfOfField: JSON = {
  oneOf: [ref('OnBehalfOf'), { type: 'null' }],
  description: 'Who this write is for. Recorded on the commit beside its author (the API key or user), never in its place. null is the same as leaving it out. A Drive answers 422 sharedfs_unsupported when it is given.',
};
const messageField: JSON = {
  type: ['string', 'null'], minLength: 1, maxLength: 2000,
  description: 'Why, recorded as the commit\'s message. Not blank, by the rule of OnBehalfOf\'s fields: a message of only spaces, newlines or invisible characters is refused. No control characters except newline and tab (a carriage return is refused). null is the same as leaving it out. A write that answers outcome noop made no commit and recorded no message: its answer names the commit it left alone. Writing bytes equal to the stored file is not that: with overwrite on, the file is replaced and the commit records the message.',
};
const SMALL_BODY = 'The body is read up to 64 KiB (413 payload_too_large past it).';
const UPLOAD_BASE_ID_PLAN = 'A commit id: plan only while it is the volume\'s head, and bind the upload to it. Another commit of the volume, or a merge queued or running on it (merge_pending: true), answers 409 head_moved, a value that names no commit of the volume (a tag or "head" included) answers 404 commit_not_found, and nothing is planned. The answer echoes base_id. The plan binds its commit: it lands with that commit as its parent, on the head, or answers 409 head_moved, also when the commit call leaves base_id out; it is never merged with another write. Without base_id the plan is not checked and a commit on a head that moved since is merged, as before.';
const UPLOAD_BASE_ID_COMMIT = 'A commit id: land only with that commit as the parent, on the head, never merged (outcome fast or noop). The head moved, or a merge is pending (merge_pending: true): 409 head_moved, nothing changed, and the upload is released (upload_released), so plan again; every later call of the upload answers head_moved. An upload planned with base_id is bound to it also when this call leaves base_id out. It must be the commit the upload was planned on (the plan\'s base_id), or 400 base_mismatch and the upload is kept. Without base_id the commit merges with what moved the head, as before.';
const UPLOAD_PAIR = 'on_behalf_of and message are one pair: the commit call\'s pair when it names either one (the other is then null), else the plan\'s pair.';

export const REQUEST_BODIES: Record<string, JSON> = {
  'POST /v1/browsers': {
    type: 'object',
    properties: {
      name: { type: 'string', minLength: 1, maxLength: 64 },
      idle_timeout_minutes: { type: 'integer', minimum: 0, maximum: 43200, default: 0, description: 'Pause after this many idle minutes; 0 = never. Open CDP traffic is not counted as activity.' },
      region: { type: 'string', description: 'Public region, as GET /v1/regions lists them.' },
      max_duration_minutes: {
        type: 'integer', minimum: 1, maximum: 10080,
        description: 'The longest the browser runs in one go. Its clock starts when the browser is ready, and again at a resume or a CDP client waking it. '
          + 'At expires_at it is paused, or deleted with on_expire "delete" (while its sandbox has a live child: paused, and deleted once the child is gone, unless resumed first). Omitted: no limit.',
      },
      on_expire: { type: 'string', enum: ['pause', 'delete'], default: 'pause', description: 'pause keeps the browser (memory, disk, cookies); delete removes it. Needs max_duration_minutes.' },
      profile_id: { type: 'string', description: 'A saved profile (bpf_…) to start from: its cookies and localStorage are loaded before the browser is returned, and the browser presents the machine the profile is pinned to (its fingerprint). A profile another browser holds (persist or exclusive) answers 409 profile_in_use with that browser\'s `browser_id`.' },
      persist: {
        type: 'boolean', default: false,
        description: 'Needs profile_id (400 without it). Every stop the API makes (pause, delete, the idle timeout, max_duration_minutes) first saves the browser into the profile, in the profile\'s format, then stops it, one save at a time; a pause or delete gives the save 45 s, a sweep 240 s. A failed or late save is recorded in last_persist_error and never blocks the stop. '
          + 'The browser holds the profile until it is deleted (the profile reads it as exclusive_browser_id): any other create from the profile, or another browser\'s save-profile into it, answers 409 profile_in_use with the holder\'s browser_id.',
      },
      extensions: {
        type: 'array', maxItems: 5, items: { type: 'string' },
        description: 'Chrome extensions from your store (bex_…, POST /v1/browsers/extensions), loaded when Chromium starts, before the browser is returned. '
          + 'An unknown one is a 404 extension_not_found. A browser with cdp_access "restricted" or a sealed profile takes only extensions whose permissions are all on its allowlist and whose content scripts all run in the page\'s own world ("world": "MAIN"); an extension\'s restricted_blockers say why not: 400 extension_not_allowed. '
          + '500 browser_extension_load_failed when they cannot be put into the browser or Chromium does not load one.',
      },
      exclusive: {
        type: 'boolean',
        description: 'true, with profile_id: this browser holds the profile until it is deleted, paused or not. While it does, every other create from the '
          + 'profile answers 409 profile_in_use with its `browser_id`, so one account never runs in two browsers at once. Needs the organization\'s browserAccounts grant: 403 browser_accounts_not_enabled without it. persist: true holds the profile the same way, without the grant.',
      },
      cdp_access: {
        type: 'string', enum: ['full', 'restricted'], default: 'full',
        description: 'restricted: every CDP client of this browser can drive its pages but cannot read its cookie jar (httpOnly cookies included), '
          + 'Cookie and Set-Cookie headers, request bodies, stored site data or the browser\'s files. A refused method answers a CDP error. '
          + 'A page script can still read what the page can (document.cookie without httpOnly cookies, localStorage). Fixed at create. '
          + 'With a sealed profile (exportable: false) it is "restricted" when left out, and "full" is refused with 400 sealed_profile_requires_restricted_cdp. '
          + '500 browser_cdp_restrict_failed when it cannot be set up; 503 browser_template_unavailable while the browser image is being updated.',
      },
      console_events: {
        type: 'boolean', default: false,
        description: 'false (the default): pages cannot tell a CDP client is attached. Playwright and Puppeteer turn on the Runtime domain, which makes Chromium '
          + 'serialize every console call for the client, and pages time that (sites show "developer tools open" or "CDP detected"); the browser answers '
          + 'that for them instead. What differs for the client: it gets none of the page\'s console calls or uncaught errors (page.on("pageerror") never '
          + 'fires; page.on("console") hears only Chrome\'s own log entries, such as a failed resource load); an exposed function is a JavaScript stand-in for '
          + 'the first moments of each new document, whose calls reach the client once the real one replaces it (a document the page leaves within those moments loses them); execution contexts have no uniqueId. '
          + 'true: clients get the page\'s console calls and uncaught errors, and pages can tell a client is attached. 500 browser_console_events_failed when '
          + 'it cannot be turned on. Fixed at create; kept across pause and resume.',
      },
      block_ads: {
        type: 'boolean', default: false,
        description: 'true: the browser never sends a request to a built-in list of ad-serving, ad-measurement and analytics-beacon hosts, '
          + 'with or without a proxy: each fails inside the browser\'s machine before any DNS lookup or connection, so pages load with fewer '
          + 'connections and fewer bytes (and fewer billed residential bytes on the managed proxy). Bot and fraud checks, CAPTCHAs, sign-in, '
          + 'consent and tag managers are never on the list. A page can tell those requests failed, as it can for a person\'s ad blocker, '
          + 'which is why it is off by default. A warm browser is still handed out at once. 500 browser_block_ads_failed when it cannot be '
          + 'set up. Fixed at create; kept across pause and resume.',
      },
      fingerprint: {
        description: 'The desktop the browser presents (user agent and client hints, screen, cores, memory, WebGL, languages, timezone), drawn from the saved profile (else the browser), so every browser started from one profile is the same machine. Omitted: the defaults below. false: Chromium as it is, for a client that brings its own.',
        oneOf: [
          { type: 'boolean', enum: [false] },
          {
            type: 'object', additionalProperties: false,
            properties: {
              country: { type: 'string', minLength: 2, maxLength: 2, description: 'ISO 3166-1 alpha-2, one the fingerprint supports (a 400 lists them): picks the languages and the timezone. Give your proxy\'s exit country. Default, when supported: behind a proxy, its country, else the exit country a lookup through the proxy finds, with the exit\'s timezone in it; else US, with no proxy and no saved profile in the timezone of the country the browser\'s region reaches the internet from (us-east: America/New_York).' },
              timezone: { type: 'string', description: 'IANA timezone, over the country\'s.' },
              locale: { type: 'string', description: 'BCP 47 locale such as de-DE, over the country\'s first language.' },
              platform: { type: 'string', enum: ['linux', 'windows', 'mac'], description: 'The operating system the browser presents. Default: the profile\'s pinned platform (BrowserProfile.fingerprint), else the installation\'s default (GET /v1/browsers/limits default_platform, linux). Given here, it wins for this browser and does not change the profile\'s pin. With windows or mac the fonts and text rendering stay Linux\'s, which fingerprint checkers that compare them with the OS flag.' },
            },
          },
        ],
      },
      proxy: ref('BrowserProxy'),
      headful: { type: 'boolean', default: false, description: 'Run Chromium headful: a real window on a virtual 1920x1080 display, with a desktop font set and WebGL, instead of headless Chromium. The same sandbox size. Works with fingerprint (its screen is the display\'s) and proxy.' },
      start_url: {
        type: 'string', maxLength: 4096,
        description: 'An http(s) URL the browser\'s start tab opens before the create answers, so the browser is handed out (a CDP URL, a live link) already on that page. '
          + 'The create answers once the navigation COMMITTED: the site\'s response headers arrived and the tab holds its document; the page may still be loading (DOMContentLoaded and load can come later). '
          + 'It opens last, after the proxy, the profile\'s cookies and the request signer are in, so its first request goes out as every later one does. An HTTP error page (404, 500) commits like any page. '
          + 'With cdp_access "restricted": the public web only (no loopback, private, link-local or local address, nor Chromium\'s DevTools port on any host), 400 otherwise. '
          + 'A navigation Chromium ends with an error (a name that does not resolve, a refused connection, a TLS error, a download, a 204) or that does not commit within 30 s fails the create with 422 start_url_failed and Chromium\'s reason (net::ERR_...), and the browser is cleaned up. '
          + 'Omitted: the browser starts on about:blank.',
      },
      web_bot_auth: { type: 'boolean', default: false, description: 'Sign every http(s) request the browser sends with an HTTP Message Signature (RFC 9421, Web Bot Auth) under the platform\'s key, so sites that verify signed agents can recognise it. Keys are listed at /.well-known/http-message-signatures-directory. 400 web_bot_auth_unavailable when the installation has no key.' },
      solve_captchas: { type: 'boolean', default: false, description: 'The browser clicks the checkbox of a Cloudflare Turnstile widget or challenge page itself, with human-like mouse movement, for every client: it waits a few seconds for a pass without a click, then clicks up to 3 times. It runs no script in the page and never reads the token. Not reCAPTCHA, hCaptcha or GeeTest. Fixed at create, and shown on every read. While a handoff is active the browser clicks nothing. An organization creates at most browsers.solve_captchas_per_hour of these in any hour in each region (20 unless the installation sets otherwise), deleted ones counted: 429 solve_captchas_rate_limited with Retry-After past it. 400 with web_bot_auth or fingerprint false. Sites\' terms may forbid automated solving.' },
      metadata: OwnerMetadata(' Returned on reads; GET /v1/browsers?metadata[key]=value lists the browsers that carry it.'),
      captcha: {
        type: 'object', additionalProperties: false,
        description: 'CAPTCHA solving (docs/browsers-captcha.md). "auto" (recommended): the browser waits for a widget to pass by itself, then solves it and puts the token in the page, so the client never sees a CAPTCHA. '
          + '"manual": only when POST /v1/browsers/{id}/captcha/solve asks. Each successful solve is billed (billing event browser.captcha_solve); failures are free. '
          + '403 captcha_solving_not_enabled unless the organization has been granted it; 400 with web_bot_auth.',
        properties: {
          solve: { type: 'string', enum: ['auto', 'manual', 'off'] },
          max_solves: { type: 'integer', minimum: 1, maximum: 100000, description: 'At most this many solves in the browser\'s life (the platform default caps it too).' },
          max_spend_usd: { type: 'number', minimum: 0.001, maximum: 10000, description: 'At most this much spent on solves in the browser\'s life.' },
          share_custom_proxy: { type: 'boolean', default: false, description: 'With a custom proxy: let IP-bound CAPTCHAs (the Cloudflare challenge page, AWS WAF) be solved through it, which gives the solver the proxy\'s address and credentials for the solve. Default false. A managed proxy\'s exit is never given to the solver: on a managed browser AWS WAF is solved without a proxy and the Cloudflare challenge page is refused (needs_own_exit).' },
        },
        required: ['solve'],
      },
      mode: {
        type: 'string', enum: ['auto'],
        description: 'auto (docs/browsers-auto.md), for a browser without a saved profile: the browser chooses what the create leaves out. It starts on its datacenter address. When a site blocks it '
          + '(a bot manager\'s block or challenge page by its own markers, a page for another country, an empty page), it takes a residential exit checked from the control plane to answer from fingerprint.country (US when none), or stays direct when none does. '
          + 'It keeps hosts that load directly off the exit (Google search), goes back to the datacenter address after clean loads of sites that never needed the exit, solves CAPTCHAs when the organization has CAPTCHA solving and captcha is left out, '
          + 'and remembers per host what the move cured. proxy, captcha and headful given beside it are kept as given (a proxy fixes the egress). Residential bytes are billed only after a site has moved the browser to the exit, and never for the hosts it keeps direct. '
          + '403 auto_mode_not_enabled unless the organization has been granted it; 400 auto_mode_profile with profile_id (a profile keeps its egress for life).',
      },
      record: {
        type: 'boolean', default: false,
        description: 'Record every running period as an H.264 MP4 (GET /v1/browsers/{id}/recordings): the pixels of the tab the agent is on, taken by the browser\'s own recorder outside every page, '
          + 'so no page can detect it. A changing tab is taken at up to 5 frames a second, a still one is looked at every 2 s and stored once. Recordings are kept 7 days after they end. '
          + 'Works with headful, proxy, profile_id and cdp_access "restricted". 500 browser_recording_failed when the recorder does not start; 503 browser_recording_unavailable when the region has no object storage.',
      },
      viewport: {
        type: 'object', additionalProperties: false,
        description: 'The page viewport (window.innerWidth x innerHeight) of a headless browser, in CSS pixels at a device pixel ratio of 1. The window is sized around it and the screen '
          + 'the fingerprint reports holds that window (the drawn screen when it fits, else the smallest common one that does). Every tab and context opens at this size; nothing '
          + 'is emulated, so a page reads the same size from every API. Default: the fingerprint\'s drawn window. 400 for a headful browser, whose window fills its 1920x1080 display.',
        properties: {
          width: { type: 'integer', minimum: 500, maximum: 1920, description: 'CSS pixels. Headless Chromium draws no window narrower than 500.' },
          height: { type: 'integer', minimum: 300, maximum: 1080 },
        },
        required: ['width', 'height'],
      },
      credentials: {
        type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 20,
        description: 'Login credentials (names or bcr_ ids, POST /v1/browsers/credentials) the browser may sign in with (POST /v1/browsers/{id}/login). '
          + 'Needs restricted CDP: left out, cdp_access is "restricted"; with cdp_access "full", 400 credentials_need_restricted_cdp. Not with headful: true '
          + '(400 credentials_not_on_headful) or a recording (400 credentials_not_with_recording): the display could show the username and the code. '
          + 'Not with a proxy of your own (400 credentials_need_managed_proxy): no proxy, or the managed one. '
          + 'An unknown one, 404 credential_not_found.',
      },
    },
  },
  'POST /v1/browsers/credentials': {
    type: 'object', additionalProperties: false,
    properties: {
      name: { type: 'string', minLength: 1, maxLength: 64, description: 'Unique in the organization: 1-64 letters, digits, "_" and "-".' },
      origins: {
        type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 10,
        description: 'Exact https origins the password may be typed on: https://host[:port], no path, no wildcard. https://example.com does not cover https://www.example.com.',
      },
      login_url: { type: 'string', description: 'Where a login starts by default: https, on one of the origins. Omitted: the first origin.' },
      username: { type: 'string', maxLength: 1024, description: 'Write-only.' },
      password: { type: 'string', minLength: 1, maxLength: 1024, description: 'Write-only.' },
      totp_secret: ref('BrowserCredentialTotp'),
    },
    required: ['name', 'origins', 'username', 'password'],
  },
  'PATCH /v1/browsers/credentials/{id}': {
    type: 'object', additionalProperties: false, description: 'Give at least one field. Resets the stop after refused logins.',
    properties: {
      name: { type: 'string', minLength: 1, maxLength: 64 },
      origins: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 10 },
      login_url: { type: ['string', 'null'], description: 'null removes it.' },
      username: { type: 'string', maxLength: 1024 },
      password: { type: 'string', minLength: 1, maxLength: 1024 },
      totp_secret: { oneOf: [ref('BrowserCredentialTotp'), { type: 'null' }], description: 'null removes it.' },
    },
  },
  'POST /v1/browsers/{id}/credentials': {
    type: 'object', additionalProperties: false,
    properties: { credentials: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 20, description: 'Names or bcr_ ids.' } },
    required: ['credentials'],
  },
  'POST /v1/browsers/{id}/login': {
    type: 'object', additionalProperties: false,
    description: 'The login starts at the credential\'s login_url (else its first origin): the caller names no URL.',
    properties: {
      credential: { type: 'string', description: 'An attached credential, by name or bcr_ id.' },
    },
    required: ['credential'],
  },
  'POST /v1/browsers/profiles': {
    type: 'object',
    description: 'Give a name, an external_id, or both.',
    properties: {
      name: { type: 'string', minLength: 1, maxLength: 64, description: 'Unique in the org: a taken name answers 409 name_taken (with the browserAccounts grant, with the holder\'s `profile_id`). Left out with an external_id: the profile is named after it.' },
      format: { type: 'string', enum: ['state', 'full'], default: 'state', description: 'full keeps the whole Chromium profile directory. An empty profile takes the format of its first save or upload.' },
      exportable: { type: 'boolean', default: true, description: 'false makes a sealed profile: it loads and saves, and its state is never downloaded.' },
      metadata: OwnerMetadata(' Returned on reads; GET /v1/browsers/profiles?metadata[key]=value lists the profiles that carry it.'),
      external_id: {
        type: 'string', minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9_.:@=+-]+$',
        description: 'Your own id for the profile, unique in the organization. When the organization already has a profile with it, that profile is answered '
          + 'as it is, with 200 and `created: false`, and nothing in this body is applied; two such creates at once make one profile. Needs the organization\'s browserAccounts grant: 403 browser_accounts_not_enabled without it.',
      },
    },
  },
  'PUT /v1/browsers/profiles/{id}/archive': {
    type: 'string', format: 'binary',
    description: 'A tar.zst of a Chromium user-data-dir (tar -C <dir> -cf - . | zstd), at most 256 MiB by default and 100 MiB through api.platinum.dev. Regular files and directories only, relative paths, a Last Version file. Checked whole before it is kept.',
  },
  'POST /v1/browsers/profiles/{id}/rollback': {
    type: 'object',
    properties: { version: { type: 'integer', minimum: 1, description: 'A kept version (GET /v1/browsers/profiles/{id}/versions).' } },
    required: ['version'],
  },
  'PATCH /v1/browsers/profiles/{id}': {
    type: 'object',
    description: 'Give at least one field.',
    properties: {
      exportable: { type: 'boolean', description: 'false seals the profile, for good. true on a sealed profile is refused with 409 profile_sealed.' },
      metadata: OwnerMetadata(' Replaces the profile\'s metadata whole.'),
      external_id: {
        type: ['string', 'null'], minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9_.:@=+-]+$',
        description: 'Set or (null) clear your own id for the profile. One that another profile has: 409 external_id_taken with that profile\'s `profile_id`. Needs the organization\'s browserAccounts grant: 403 browser_accounts_not_enabled without it.',
      },
    },
  },
  'PUT /v1/browsers/profiles/{id}/state': ref('BrowserStorageState'),
  'POST /v1/browsers/{id}/save-profile': {
    type: 'object',
    properties: {
      profile_id: { type: 'string', description: 'The profile to save this running browser into: a new version of a full profile, or its storage state replaced. '
        + 'Into a sealed profile only from a browser with cdp_access "restricted" (409 sealed_profile_requires_restricted_cdp) that the sandbox API never reached (409 profile_sealed).' },
      format: { type: 'string', enum: ['state', 'full'], description: 'The profile\'s own format when left out. full closes and restarts the browser\'s Chromium to copy its profile directory consistently: open tabs close and CDP connections drop.' },
      service_worker_cache: { type: 'boolean', default: false, description: 'Full only: keep the Cache API storage of service workers, which is left out by default.' },
      require_origins: {
        type: 'array', minItems: 1, maxItems: 20, items: { type: 'string', maxLength: 2048 },
        description: 'A guarded save: http(s) origins (scheme, host and optional port, such as https://github.com) the browser\'s cookie jar must hold cookies for. '
          + 'A cookie counts for an origin when the browser would send it there: its domain is the origin\'s host (or a parent domain, for a domain cookie), it is not Secure on an http origin, and it has not expired. '
          + 'A jar short of any origin is refused with 409 profile_save_refused and the profile is left exactly as it was, so a browser that was signed out (or never signed in) cannot replace a good profile.',
      },
      min_cookies: {
        type: 'integer', minimum: 1, maximum: 10000,
        description: 'With require_origins: the cookies each origin needs (default 1); a site that keeps a preference cookie after sign-out needs its signed-in count here. '
          + 'Alone: the cookies the whole jar needs. Short of it, 409 profile_save_refused and the profile is left as it was.',
      },
    },
    required: ['profile_id'],
  },
  'POST /v1/browsers/{id}/load-profile': {
    type: 'object',
    description: 'Load a profile into this running browser, replacing everything it stores: Chromium starts again on the profile\'s directory (a full profile), or on an empty one that the storage state is then loaded into (a state profile, or one with nothing saved). '
      + 'Open tabs close and CDP connections drop. The browser keeps its fingerprint and exit. A sealed profile marks the browser: it saves only into sealed profiles from then on. '
      + 'A sealed profile loads only into a browser with cdp_access "restricted" (409 sealed_profile_requires_restricted_cdp) that the sandbox API never reached (409 profile_sealed). '
      + '409 browser_not_running; 409 persist_profile_mismatch when a persist browser is given a profile other than its own; 409 profile_chromium_newer.',
    properties: { profile_id: { type: 'string', description: 'The profile to load (bpf_…).' } },
    required: ['profile_id'],
  },
  'POST /v1/browsers/{id}/uploads': {
    type: 'string', format: 'binary',
    description: 'The file\'s bytes, with ?name=. Or multipart/form-data with exactly one file part (curl -F file=@invoice.pdf), '
      + 'named by its filename unless ?name= is given. At most 100 MiB (less where the host transport takes less in one write; 413 payload_too_large), '
      + 'and 1 GiB of uploads per browser (413 uploads_full). A file of the same name is replaced.',
  },
  'POST /v1/browsers/{id}/live-url': {
    type: 'object', additionalProperties: false,
    properties: {
      mode: { type: 'string', enum: ['view', 'control', 'drive'], default: 'view', description: 'view: watch. control: watch and send mouse, keys and text. drive: control, and open, close and move tabs on the public web (go to an address, back, forward, stop).' },
      ttl_seconds: { type: 'integer', minimum: 60, maximum: 86400, default: 3600, description: 'How long the link opens new connections. An open one stays until closed, revoked or rotated.' },
      allowed_origins: {
        type: 'array', items: { type: 'string', maxLength: 300 }, minItems: 1, maxItems: 20,
        description: 'control or drive only. While this link is connected, every top-level page in the browser stays on these http(s) origins '
          + '(e.g. https://www.linkedin.com): a link click, a redirect, a form post, a script, a new tab or the link\'s own address bar that would leave them is '
          + 'stopped in the browser, the tab stays where it was, and the link is told. Enforced in the browser\'s guest, not by the page. Frames inside an allowed page '
          + 'are not limited. The agent\'s own CDP connection is not limited. Omitted: no limit.',
      },
      allow_subdomains: { type: 'boolean', default: false, description: 'With allowed_origins: allow each origin\'s site (its registrable domain) and every host under it, same scheme and port, for sign-ins that hop between hosts of one site.' },
    },
  },
  'POST /v1/browsers/{id}/handoff': {
    type: 'object', additionalProperties: false,
    properties: {
      instructions: { type: 'string', maxLength: 2000, description: 'What the person should do, shown on the live page.' },
      timeout_seconds: { type: 'integer', minimum: 30, maximum: 3600, default: 600, description: 'The handoff ends by itself (timeout) after this.' },
      block: { type: 'string', enum: ['input', 'all'], default: 'input', description: 'What connections made with the browser\'s CDP URL (the agent\'s) lose meanwhile.' },
      mode: { type: 'string', enum: ['control', 'drive'], default: 'control', description: 'The person\'s live link. drive: they can also go to an address, and open and close tabs (the public web only).' },
    },
  },
  'POST /v1/browsers/{id}/handoff/complete': {
    type: 'object', additionalProperties: false,
    properties: {
      result: { type: 'string', enum: ['done', 'failed'], default: 'done' },
      note: { type: 'string', maxLength: 500 },
      handoff_id: { type: 'string', pattern: '^hnd_[0-9A-HJKMNP-TV-Z]{26}$', description: 'End only this handoff: 409 no_active_handoff when another one, or none, is active.' },
    },
  },
  'POST /v1/browsers/{id}/captcha/solve': {
    type: 'object', additionalProperties: false,
    description: 'One pass over the browser\'s open pages now: each open CAPTCHA (of `type`, when given) is solved and its token put in the page. Needs a browser created with captcha "manual" or "auto".',
    properties: {
      type: { type: 'string', enum: ['recaptcha_v2', 'recaptcha_v3', 'turnstile', 'cloudflare_challenge', 'aws_waf', 'geetest'] },
      action: { type: 'string', maxLength: 200, description: 'reCAPTCHA v3: the action the site asks its token for. The token is returned, for the site\'s own call.' },
    },
  },
  'POST /v1/browsers/{id}/cdp-url': {
    type: 'object',
    properties: {
      ttl_seconds: { type: 'integer', minimum: 60, maximum: 86400, default: 3600 },
      rotate: { type: 'boolean', default: false, description: 'Invalidate every earlier CDP URL of this browser. Needs a running browser.' },
    },
  },
  'POST /v1/browsers/signing-keys': {
    type: 'object', additionalProperties: false,
    properties: {
      name: { type: 'string', minLength: 1, maxLength: 64 },
      signature_agent: { type: 'string', maxLength: 2048, description: 'Your own directory URL (https, no query). Omitted: Platinum hosts a directory for your organization.' },
      private_key: {
        description: 'Upload your own Ed25519 private key: PKCS#8 PEM, or a JWK with kty OKP, crv Ed25519 and d. Omitted: Platinum generates one. '
          + 'Stored sealed and never returned. Any other kind of key is refused with 400 unsupported_key_type.',
        oneOf: [{ type: 'string', maxLength: 8192 }, { type: 'object', additionalProperties: true }],
      },
    },
  },
  'POST /v1/browsers/extensions': {
    type: 'string', format: 'binary',
    description: 'The extension: a CRX (version 2 or 3) or a zip of an unpacked extension, at most 10 MiB (40 MiB unpacked, 3000 files). '
      + 'Send it raw (application/zip, application/x-chrome-extension or application/octet-stream), or as multipart/form-data with a `file` part and `name` and `allow_permissions` fields. '
      + 'manifest_version 3 only. 400 extension_invalid names what is wrong; 413 payload_too_large past the size. '
      + 'debugger, nativeMessaging, proxy and privacy are refused (400 extension_permission_refused) unless named in allow_permissions. At most 50 per organization (409 extension_limit); one upload at a time per organization (429 extension_upload_busy, Retry-After).',
  },
  'POST /v1/browsers/signing-keys/{id}/rotate': {
    type: 'object', additionalProperties: false,
    properties: {
      overlap_seconds: { type: 'integer', minimum: 0, maximum: 2592000, default: 86400, description: 'How long the old key stays published and signing beside the new one.' },
      private_key: {
        description: 'The new key, as for create. Omitted: Platinum generates one.',
        oneOf: [{ type: 'string', maxLength: 8192 }, { type: 'object', additionalProperties: true }],
      },
    },
  },
  'POST /v1/inference/chat/completions': ref('ChatCompletionRequest'),
  'POST /v1/workers/{name}/versions': {
    type: 'object',
    description: 'multipart/form-data: the built module and the manifest celld needs. The server computes version and module digests.',
    properties: {
      bundle: { type: 'string', format: 'binary', description: 'The built main module (esbuild output), ≤ 32 MiB.' },
      manifest: { type: 'string', description: 'JSON: {script_name, main_module, do_classes?, sqlite_classes?, raw_metadata?} — the wrangler name, the entry file name, Durable Object classes, and the raw wrangler bindings/migrations.' },
    },
    required: ['bundle', 'manifest'],
  },
  'POST /v1/workers/{name}/activate': {
    type: 'object', properties: { version: { type: 'string', description: '16 hex, from POST …/versions' } }, required: ['version'],
  },
  'POST /v1/workers/{name}/storage-credentials': {
    type: 'object', properties: { ttl_seconds: { type: 'integer', minimum: 60, maximum: 43200, description: 'Default 3600.' } },
  },
  'POST /v1/sandboxes': CreateRequest,
  'POST /v1/templates/{id}/prepare': {
    type: 'object',
    description: 'Prepare one exact, owned ready CAS template in a public region authorized for the organization.',
    properties: { region: { type: 'string', minLength: 1, description: 'Public region key, e.g. us-east. Datacenter codes are not accepted.' } },
    required: ['region'],
    additionalProperties: false,
  },
  // ── Volumes v1 ──
  'POST /v1/volumes': {
    type: 'object',
    description: 'Either a name or {"temporary": true}.',
    properties: {
      name: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$' }, temporary: { type: 'boolean' }, sync_mode: syncMode,
      type: { type: 'string', enum: ['sharedfs', 'block'], description: 'The volume type, fixed at create: sharedfs is a Drive, block is a Disk. Default sharedfs while a host serves Drives, block otherwise; block when only sync_mode is given. An explicit \"sharedfs\" where no host serves Drives answers 503 sharedfs_unavailable, never block instead.' },
      region: { type: 'string', description: 'Public region, as GET /v1/regions lists them. Default: the region of the control plane that serves the request. The volume can only be mounted by sandboxes in its region.' },
      source: ref('VolumeSourceInput'),
      retention: { oneOf: [ref('VolumeRetention'), { type: 'null' }], description: 'The volume\'s own history retention; absent or null: the default policy. Disks only: it asks for a Disk when no type is given, and with type "sharedfs" it is a 400.' },
      if_exists: { type: 'string', enum: ['open', 'error'], default: 'error', description: 'What a taken name does. "error": a 409 volume_exists. "open": answers that volume (200) instead of making one (201). An open never changes retention: a different one is a 409 retention_mismatch. Not with temporary.' },
    },
  },
  'PUT /v1/volumes/{v}': {
    type: 'object',
    description: 'Open the volume named in the path, or create it. sync_mode is accepted and ignored: an existing volume opens as it is. An open never changes retention: it compares the mode, a window\'s days and keep_last, and max_stored_bytes only when the open names it; a difference is a 409 retention_mismatch. Omit it (or send null) to open whatever exists. A retention on an existing Drive is a 400.',
    properties: { sync_mode: syncMode, retention: { oneOf: [ref('VolumeRetention'), { type: 'null' }], description: 'For a create: the volume\'s own history retention.' } },
  },
  'POST /v1/volumes/{v}/source': {
    allOf: [ref('VolumeSourceInput'), { type: 'object', properties: { dry_run: { type: 'boolean', description: 'Test the bucket and save nothing. With no other field, tests the connected bucket\'s stored keys.' } } }],
  },
  'POST /v1/volumes/sources/test': { type: 'object', properties: { source: ref('VolumeSourceInput') }, required: ['source'] },
  'POST /v1/volumes/{v}/source/sync': { type: 'object', properties: {
    direction: { type: 'string', enum: ['import', 'export', 'verify'], default: 'import', description: 'verify compares the bucket with the volume (count, size, MD5 or SHA-256) and writes neither.' },
    resume: { type: 'boolean', description: 'import only: continue the last failed or cancelled import from where it stopped.' },
  } },
  'PATCH /v1/volumes/{v}': {
    type: 'object',
    description: 'Any of name, durability and retention, in one update (vol/service.ts updateVolume). sync_mode is accepted and ignored. An empty body is a 400. A retention change writes a volume.update audit entry (the old and the new setting) before the answer; if that write fails, the change stands and the failure is logged. It applies at the next hourly retention run.',
    minProperties: 1,
    properties: {
      name: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$' },
      sync_mode: syncMode,
      durability: { type: 'string', enum: ['async', 'fsync'], description: '"fsync": an acknowledged fsync survives losing the host, on a root disk or an exclusive mount only, from each mount\'s next start.' },
      retention: { oneOf: [ref('VolumeRetention'), { type: 'null' }], description: 'The volume\'s own history retention; null goes back to the default policy. From never_expire to a window (or null), the next retention run deletes the history outside it. A Drive takes only null (400 otherwise).' },
      s3_config: { type: 'object', minProperties: 1, description: 'The volume\'s settings as an S3 bucket: only the sections named change (cors, lifecycle, upload, public_read, mapped_keys), and null removes one. Applied after the other fields; the answer carries the whole result.' },
    },
  },
  'PUT /v1/volumes/{v}/tags/{tag}': { type: 'object', properties: { commit: { type: 'string', description: 'A commit id, a tag, or "head" (default).' } } },
  'POST /v1/volumes/{v}/convert': {
    type: 'object',
    description: `${SMALL_BODY} Converts a volume between a Disk and a Drive, in place: the same id, name, size and mount paths, with running sandboxes switched without a restart. to "shared" makes a Disk a Drive; to "block" makes a Drive a Disk, whether it was converted before or created as a Drive. Refused, starting nothing: 409 already_shared, already_block, not_drive_mode (an older Disk whose sync the platform has not updated yet: detach all mounts and wait), temporary_volume, own_retention (PATCH retention null first), root_disk, exclusive_mount, guest_cannot_share, host_cannot_share, too_large, block_head_gone, convert_in_progress; 503 sharedfs_unavailable, volume_not_ready.`,
    properties: {
      to: { type: 'string', enum: [...CONVERT_TARGETS], description: 'shared makes the volume a Drive (type sharedfs); block makes it a Disk (type block).' },
      dry_run: { type: 'boolean', description: 'Run the checks and start nothing: 200 eligible, or the refusal.' },
    },
    required: ['to'],
  },
  'POST /v1/volumes/{v}/restore': {
    type: 'object',
    description: SMALL_BODY,
    properties: { to: { type: 'string', description: 'A commit id or tag.' }, on_behalf_of: onBehalfOfField, message: messageField },
    required: ['to'],
  },
  'POST /v1/volumes/{v}/commit': { type: 'object', properties: { mount_id: { type: 'string', description: 'Commit only this mount (default: every read/write mount in a running sandbox).' }, command_ids: { type: 'array', items: { type: 'string' }, description: 'Poll the commits a 202 of this volume named instead of starting new ones.' } } },
  'POST /v1/volumes/{v}/fork': { type: 'object', properties: { name: { type: 'string' }, at: { type: 'string', description: 'A commit id, tag or "head" (default).' } }, required: ['name'] },
  'POST /v1/volumes/{v}/redactions': {
    type: 'object',
    description: `${SMALL_BODY} Removes the content the named versions added or changed, for good. Every other version reads as before. The content is matched by its bytes in every kept version, at any place in the image: a kept version that still serves it as live data is a 409 content_still_live naming it and the path, and the request changes nothing. A named version whose changed files hold only bytes its base already serves in a file is a 422 nothing_to_redact naming it, its base and added_by (the kept version that added that content). A folder (sub_path) version alone is a 422 not_redactable; name it with the version its merge made. One redaction checks up to 50,000 kept versions and 64 GiB of distinct data, and the host's answer (a new image.json per kept version) must fit in 112 MiB; past either, a 422 redaction_too_large.`,
    properties: {
      commits: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 100, description: 'Commit ids of the volume. Never the head.' },
      reason: { type: 'string', minLength: 1, maxLength: 1000, description: 'Why; kept on the record and the audit entry.' },
      confirm_data_loss: { type: 'boolean', enum: [true], description: 'Required (true) unless dry_run.' },
      dry_run: { type: 'boolean', description: 'Compute the plan (the versions, the holders to scrub, blockers and forks) and change nothing.' },
    },
    required: ['commits', 'reason'],
  },
  'PUT /v1/volumes/{v}/files/content': { type: 'string', format: 'binary', description: 'The file bytes, at most 64 MiB. Larger files use the upload protocol.' },
  'POST /v1/volumes/{v}/files/upload': {
    type: 'object',
    properties: {
      overwrite: { type: 'boolean', default: false },
      files: {
        type: 'array', maxItems: 10000,
        items: {
          type: 'object',
          properties: {
            path: { type: 'string' }, size: { type: 'integer' }, mode: { type: 'integer' }, mtime: { type: 'integer', description: 'Unix ms.' },
            blocks: { type: 'array', items: { type: 'string' }, description: 'sha256 of each 1 MiB chunk of the file, in order; the last may be short.' },
          },
          required: ['path', 'size', 'blocks'],
        },
      },
      dirs: { type: 'array', items: { type: 'string' } },
      removes: {
        type: 'array', maxItems: 10000, items: { type: 'string' },
        description: 'Paths the commit removes, in the same commit as files and dirs: removes run first, so removing /a and writing /b is a rename. A folder is removed with its contents. A path may not also be in files or dirs (400). A plan may hold only removes. A path the plan\'s base lacks refuses the whole commit with 409 path_not_found (path names it) and nothing changes. A gateway that cannot apply removes answers the plan 409 removes_unsupported, and nothing is planned.',
      },
      base_id: { type: 'string', description: UPLOAD_BASE_ID_PLAN },
      on_behalf_of: { ...onBehalfOfField, description: `Kept with the plan and recorded on its commit. ${UPLOAD_PAIR}` },
      message: { ...messageField, description: `Kept with the plan and recorded on its commit. ${UPLOAD_PAIR}` },
    },
  },
  'PUT /v1/volumes/{v}/files/upload/{uploadId}/blocks/{sha}': { type: 'string', format: 'binary', description: 'One chunk, at most 1 MiB; its sha256 must equal {sha}.' },
  'POST /v1/volumes/{v}/files/upload/{uploadId}/commit': {
    type: 'object',
    description: `Optional: an empty body is {}; any other body must be a JSON object (400 bad_request). ${UPLOAD_PAIR} Two commit calls of one upload, at the same time or one after the other, make at most one commit. A call of an upload that another call committed records nothing new: it answers that commit, with the pair that commit was recorded with, and the outcome as it stands: fast after fast, merged after merged, queued while the merge has not landed, noop after noop. ${SMALL_BODY}`,
    properties: { base_id: { type: 'string', description: UPLOAD_BASE_ID_COMMIT }, on_behalf_of: onBehalfOfField, message: messageField },
  },
  'POST /v1/volumes/{v}/files/copy': {
    type: 'object',
    description: SMALL_BODY,
    properties: { src: { type: 'string' }, dst: { type: 'string' }, recursive: { type: 'boolean' }, overwrite: { type: 'boolean' }, on_behalf_of: onBehalfOfField, message: messageField },
    required: ['src', 'dst'],
  },
  'POST /v1/volumes/{v}/files/move': {
    type: 'object', description: SMALL_BODY,
    properties: { src: { type: 'string' }, dst: { type: 'string' }, overwrite: { type: 'boolean' }, on_behalf_of: onBehalfOfField, message: messageField }, required: ['src', 'dst'],
  },
  'POST /v1/volumes/{v}/files/symlink': {
    type: 'object', description: `Drives only (a Disk answers 422 block_unsupported). Makes path a symbolic link to target, with any missing parents; a link already at path is replaced, a file or folder there is 409 path_exists. ${SMALL_BODY}`,
    properties: {
      path: { type: 'string', description: 'The link.' }, target: { type: 'string', description: 'What the link points to, 1 to 4095 bytes, kept as given.' },
      mtime_ms: { type: 'integer', description: 'The link\'s modification time, unix ms.' },
    },
    required: ['path', 'target'],
  },
  'PATCH /v1/volumes/{v}/files': {
    type: 'object', description: `Drives only (a Disk answers 422 block_unsupported). Sets an existing file's, folder's or link's permission bits and/or modification time without rewriting it: the bytes and the version stay. At least one of mode (not 0) and mtime_ms is required. A link takes no mode (400). ${SMALL_BODY}`,
    properties: {
      path: { type: 'string' },
      mode: { type: 'integer', description: 'Permission bits (an integer, or an octal string such as "755").' },
      mtime_ms: { type: 'integer', description: 'Modification time, unix ms.' },
    },
    required: ['path'],
  },
  'POST /v1/volumes/{v}/files/folder': {
    type: 'object', description: SMALL_BODY,
    properties: {
      path: { type: 'string', description: 'The folder, created with any missing parents.' },
      mode: { type: 'integer', description: 'Drives: the folder\'s mode.' }, mtime_ms: { type: 'integer', description: 'Drives: its modification time, unix ms.' },
      on_behalf_of: onBehalfOfField, message: messageField,
    },
    required: ['path'],
  },
  'POST /v1/sandboxes/{id}/volumes/{mount}': {
    type: 'object',
    description: '{mount} is the URL-encoded absolute mount path (e.g. %2Fdata).',
    properties: { volume: { type: 'string' }, read_only: { type: 'boolean' }, subdir: { type: 'string' }, required: { type: 'boolean', default: true, description: 'false: the mount never fails the attach: one that cannot be prepared answers 202 with the mount held. When it cannot be prepared or attached (a sub_path image still being derived or failing, the folder too large, the volume busy, flushing, missing or in another region, the host or guest refusing it), the sandbox boots without it and the mount is held: state "pending" (retried automatically with backoff, 2 s doubling to 5 min) or "failed" (retried when the volume\'s head or the size cap changes), with `code`, `error` and, for sub_path_too_large, `bytes` and `max_bytes`. Nothing is left at the mount path until it is mounted. true (the default): any failure fails the request, as always. An exclusive mount is always required.' }, ref: { type: 'string', description: 'Read-only mounts only: a tag or commit id to serve instead of the head.' }, mount_path: { type: 'string', description: 'The mount path, when {mount} is not one.' }, share: { type: 'string', enum: ['node', 'private'], default: 'private', description: 'Accepted for compatibility and ignored: a Disk mount is always private (its own copy) and counts toward max_mounts_per_sandbox, "node" included; a Drive mount is always shared. share_effective says what runs.' }, share_fallback: { type: 'string', enum: ['refuse', 'private'], description: 'Accepted for compatibility and ignored.' } },
    required: ['volume'],
  },
  'POST /v1/sandboxes/{id}/volumes/{mount}/commit': { type: 'object', properties: { wait: { type: 'boolean', default: true }, command_id: { type: 'string', description: 'Poll a commit this mount already started (the command_id of its 202) instead of starting one.' } } },
  'POST /v1/sandboxes/{id}/volumes/{mount}/pull': { type: 'object', properties: { command_id: { type: 'string', description: 'Poll a pull this mount already started (the command_id of its 202, or of a 503 commit_failed) instead of starting one.' } } },
  'POST /v1/sandboxes/{id}/network': {
    ...NetworkSpec,
    description: 'Replaces the whole policy: {} clears every rule. The wrapped create form {"network": {...}, "allow_internet_access": false} is accepted too. On a running sandbox the host applies it before the response. On a stopped, archived or failed-start sandbox it is stored and answered with pending: true and applied_at: null; the next start applies it before the guest\'s first packet. Any other state answers 409 sandbox_not_running with retryable: true.',
    properties: { ...(NetworkSpec.properties as Record<string, JSON>), allow_internet_access: allowInternetAccess },
  },
  'POST /v1/sandboxes/{id}/clone': {
    type: 'object',
    description: 'Clone the latest or selected sandbox snapshot.',
    properties: {
      snapshot_id: { type: 'string' },
    },
    additionalProperties: false,
  },
  'POST /v1/sandboxes/{id}/fork': {
    type: 'object',
    description: 'Snapshot a running sandbox and clone it.',
    properties: {},
    additionalProperties: false,
  },
  'POST /v1/apps': {
    type: 'object',
    description: 'Without a `source` the app is made and nothing is deployed.',
    properties: {
      slug: APP_SLUG,
      region: { type: 'string', minLength: 1, maxLength: 64, description: 'Only one that this API serves itself, which it is without this.' },
      ...appFields(false),
    },
    required: ['slug'],
  },
  'PATCH /v1/apps/{id}': {
    type: 'object',
    description: 'What is left out stays as it is. A change to what a release is made of queues one, and the release that serves is not touched. Not for an app that was never deployed, or is stopped: there the change waits for its deploy, or its start.',
    properties: {
      ...appFields(true),
      env_mode: { type: 'string', enum: ['replace', 'merge'], default: 'replace', description: 'How `runtime_env` and `build_env` apply. `replace`: a plain variable that they do not name is removed, a secret one is kept. `merge`: only those that they name change.' },
      previews: { type: 'object', description: 'Of its pull requests: whether they get one, and the variables that one is given.', properties: {
        enabled: { type: 'boolean' }, runtime_env: appEnvIn(true, 'What a preview runs with.'), build_env: appEnvIn(true, 'What it is built with.'),
      }, additionalProperties: false },
    },
  },
  'POST /v1/apps/{id}/deploy': {
    type: 'object',
    description: 'Without a `source`, what the app is made from already: of a git repository, the newest commit of its branch. It starts an app that is stopped, and lets pushes deploy again after a rollback.',
    properties: { source: { ...ref('AppSource'), description: 'The app is made from this from now on.' } },
  },
  'POST /v1/apps/{id}/rollback': {
    type: 'object',
    description: 'The code, the variables and the size of that release become the app\'s. Without either field: the release that served before this one. Pushes deploy nothing after it, until the next deploy by hand.',
    properties: { to_release: { type: 'integer', description: 'By its number.' }, to_deployment_id: { type: 'string', description: 'By its id.' } },
  },
  'POST /v1/apps/{id}/domains': {
    type: 'object',
    properties: { hostname: { type: 'string', description: 'Such as app.example.com: no scheme, port, path or wildcard.' } },
    required: ['hostname'],
  },
  'PATCH /v1/apps/{id}/domains/{did}': {
    type: 'object',
    properties: { redirect_to: { type: ['string', 'null'], description: 'Another hostname of the app, which serves. null: this one serves the app itself.' } },
    required: ['redirect_to'],
  },
  'POST /v1/apps/projects': { type: 'object', properties: { name: PROJECT_NAME }, required: ['name'], additionalProperties: false },
  'PATCH /v1/apps/projects/{id}': { type: 'object', properties: { name: PROJECT_NAME }, additionalProperties: false },
  'POST /v1/apps/templates/{id}/deploy': {
    type: 'object',
    properties: {
      slug: APP_SLUG, name: { type: 'string', maxLength: 128, description: 'The template\'s when it is not set.' },
      region: { type: 'string', minLength: 1, maxLength: 64, description: 'Only one that this API serves itself, which it is without this.' },
      env: { type: 'object', additionalProperties: { type: 'string' }, description: 'The answers to what the template `asks` for: all of them, and nothing else.' },
      access_secret: { type: 'string', minLength: 8, maxLength: 512, description: 'The password or the token of an app that is not public. Not sent, one is made up, and is in the answer.' },
    },
    required: ['slug'],
    additionalProperties: false,
  },
  'POST /v1/apps/connections': {
    type: 'object',
    properties: {
      token: { type: 'string', minLength: 1, maxLength: 4096, description: 'An access token of GitHub. It is stored encrypted and never shown again.' },
      name: { type: 'string', maxLength: 128, description: 'The account it is of when it is not set.' },
    },
    required: ['token'],
  },
  'POST /v1/apps/static/presign': {
    type: 'object',
    properties: { size_bytes: { type: 'integer', minimum: 1, maximum: 262144000, description: 'How large the upload will be: the address then takes exactly that. Without it, one that is too large is refused only when it is deployed.' } },
  },
  'POST /v1/apps/log-targets': {
    type: 'object',
    properties: {
      format: { type: 'string', enum: ['otlp', 'jsonl'], description: '`otlp`: OTLP over HTTP, as protobuf. `jsonl`: one JSON object a line. Both are gzipped POST requests.' },
      url: { type: 'string', maxLength: 2048, description: 'https, on port 443, and a service outside this platform. For `otlp` without a path, /v1/logs is added.' },
      headers: LOG_TARGET_HEADERS,
      app_id: { type: ['string', 'null'], description: 'Send only the logs of this app. Without it: of all apps of the organization, also those to come.' },
    },
    required: ['format', 'url'],
    additionalProperties: false,
  },
  'PATCH /v1/apps/log-targets/{id}': {
    type: 'object',
    description: 'What waits goes to the target as it is after the change.',
    properties: {
      url: { type: 'string', maxLength: 2048, description: 'If the target has headers, `headers` must be sent with it.' },
      headers: { ...LOG_TARGET_HEADERS, description: 'All of them: the ones before are gone.' },
      resume: { type: 'boolean', enum: [true], description: 'Try again now, also one that was switched off.' },
    },
    additionalProperties: false,
  },
  'PUT /v1/apps/{id}/alerts/{kind}': {
    type: 'object',
    description: 'Only the fields that are sent change. A field the kind does not have is refused.',
    properties: {
      on: { type: 'boolean' },
      threshold: { type: 'number', minimum: 1, maximum: 100, description: 'Percent, for `cpu` (the average over the app\'s VMs), `memory` (its fullest VM, without what is only file cache; files in /tmp count, as they are kept in memory) and `disk` (its fullest VM). It fires above it.' },
      for_minutes: { type: 'integer', enum: [1, 2, 5, 10, 15, 30], description: 'Not for `deploy_failed`.' },
      email: { type: 'boolean' },
      webhook: { type: 'boolean' },
    },
    additionalProperties: false,
  },
  'POST /v1/apps/{id}/exec': {
    type: 'object',
    description: 'Runs in one of the app\'s VMs, never in all of them; the answer\'s `vm` says which.',
    properties: {
      cmd: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 64, description: 'The program and its arguments. Not a shell line: for one, ["sh", "-c", line].' },
      cwd: { type: 'string' },
      env: { type: 'object', additionalProperties: { type: 'string' } },
      timeout_ms: { type: 'integer', minimum: 100, maximum: 85000, default: 30000 },
    },
    required: ['cmd'],
  },
  'POST /v1/apps/{id}/vms/{vm}/exec': {
    type: 'object',
    description: 'Runs in this VM of the app, an `id` from `vms` of GET /v1/apps/{id}, or nowhere.',
    properties: {
      cmd: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 64, description: 'The program and its arguments. Not a shell line: for one, ["sh", "-c", line].' },
      cwd: { type: 'string' },
      env: { type: 'object', additionalProperties: { type: 'string' } },
      timeout_ms: { type: 'integer', minimum: 100, maximum: 85000, default: 30000 },
    },
    required: ['cmd'],
  },
  'POST /v1/sandboxes/{id}/exec': {
    type: 'object',
    properties: {
      cmd: {
        description: 'Command as argv array, or a string run via sh -c.',
        oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
      },
      timeout_ms: { type: 'integer', minimum: 100, maximum: 300000 },
    },
    required: ['cmd'],
  },
  // Managed processes. `timeout_ms` defaults to 0 = NO timeout, the opposite of
  // /exec's 30s: a process you asked the guest to own must not vanish at 30s.
  'POST /v1/sandboxes/{id}/processes': {
    type: 'object',
    description: 'Start a process the guest agent owns. Returns as soon as the fork succeeds — the process outlives this request, unlike /exec, which SIGKILLs its process group on return.',
    properties: {
      cmd: {
        description: 'Command as argv array, or a string run via sh -c.',
        oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
      },
      cwd: { type: 'string', description: 'Defaults to "/". Must exist.' },
      env: { type: 'object', additionalProperties: { type: 'string' }, description: 'Merged over the sandbox\'s own envVars, which are injected automatically.' },
      pty: { type: 'boolean', description: 'Allocate a PTY. stdout and stderr are then inherently merged: everything arrives on stdout and stderr stays empty.' },
      cols: { type: 'integer', minimum: 1, maximum: 1000 },
      rows: { type: 'integer', minimum: 1, maximum: 1000 },
      timeout_ms: { type: 'integer', minimum: 0, maximum: 86400000, default: 0, description: '0 = no timeout. Above 0 the guest SIGKILLs the group at the deadline and marks the record timed_out.' },
    },
    required: ['cmd'],
  },
  'POST /v1/sandboxes/{id}/keys': {
    type: 'object',
    description: 'Mint a key confined to this sandbox. A key that is itself confined to a sandbox mints only for that sandbox\'s direct children: 403 key_not_narrower for its own sandbox. 409 delegation_too_deep more than 15 levels below a root, sandbox_key_limit past 5 live keys per sandbox, delegated_key_limit past 1000 per organization.',
    properties: {
      name: { type: 'string', minLength: 1, maxLength: 120 },
      expires_at: { type: 'string', format: 'date-time', description: 'Default 24 h from now, at most 30 days, and never later than the expiry of the key making the call.' },
    },
    additionalProperties: false,
  },
  'POST /v1/sandboxes/{id}/schedules': {
    type: 'object',
    description: 'Schedule a command on this sandbox. 403 schedules_not_enabled while the feature is off; 400 invalid_cron with the reason; 409 too_many_schedules past 10 per sandbox.',
    properties: {
      cron: { type: 'string', maxLength: 200, description: 'Five fields (minute hour day-of-month month day-of-week) or an alias (@hourly, @daily, @weekly, @monthly, @yearly), in UTC.' },
      cmd: {
        description: 'Command as argv array, or a string run via sh -c.',
        oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
      },
      timeout_s: { type: 'integer', minimum: 1, maximum: 86400, default: 3600, description: 'The run\'s deadline: the guest kills the process at it and the run is timed_out.' },
      stop_after: { type: 'boolean', default: true, description: 'Stop the sandbox once the run exits, if the run was what started it.' },
    },
    required: ['cron', 'cmd'],
    additionalProperties: false,
  },
  'POST /v1/sandboxes/{id}/processes/{handle}/stdin': {
    type: 'object',
    properties: {
      data: { type: 'string', default: '' },
      encoding: { type: 'string', enum: ['utf8', 'base64'], default: 'utf8', description: 'How `data` should be read. Use base64 for bytes that are not valid UTF-8.' },
      close: { type: 'boolean', default: false, description: 'Close stdin AFTER writing — the only way to finish an EOF-terminated reader. `data` may be empty.' },
    },
  },
  'POST /v1/sandboxes/{id}/processes/{handle}/signal': {
    type: 'object',
    properties: {
      signal: { oneOf: [{ type: 'integer', minimum: 1, maximum: 64 }, { type: 'string' }], description: 'Number, or a name like "SIGTERM"/"TERM".' },
      group: { type: 'boolean', description: 'Defaults to true in the guest: signal the whole process group, which is what actually stops a shell that spawned children.' },
    },
    required: ['signal'],
  },
  'POST /v1/sandboxes/{id}/processes/{handle}/resize': {
    type: 'object',
    description: 'PTY-mode processes only; 409 not_a_pty otherwise.',
    properties: {
      cols: { type: 'integer', minimum: 1, maximum: 1000 },
      rows: { type: 'integer', minimum: 1, maximum: 1000 },
    },
    required: ['cols', 'rows'],
  },
  'PATCH /v1/sandboxes/{id}': {
    type: 'object',
    description: 'Fields that are absent are left unchanged, including a body that names neither field. Only an explicit name of null or blank clears the name.',
    properties: {
      name: { type: ['string', 'null'], description: 'Display label; null/blank clears it.' },
      auto_resume: { type: 'boolean', description: 'Whether an inbound request to an exposed port wakes the sandbox while it is stopped or archived.' },
      max_cost_usd: { type: ['number', 'null'], exclusiveMinimum: 0, maximum: 1000000, description: 'Spend cap for this sandbox over its life, in dollars; null removes it.' },
      auto_stop_minutes: { type: 'integer', minimum: 0, maximum: 43200, description: 'The idle timer: a running sandbox with no activity for this many minutes is stopped. 0 = never stopped for idleness (a spend cap or ttl_seconds still stops it). Audited as sandbox.lifecycle_timers.update.' },
      ttl_seconds: { type: 'integer', minimum: 60, maximum: 86400, description: 'A new hard lifetime, counted from now: expires_at becomes now + ttl_seconds (extend or shorten). Applied together with the other fields: a PATCH refused for any of them (409 name_taken) leaves expires_at unchanged.' },
    },
  },
  'POST /v1/sandboxes/{id}/runner/finish': {
    type: 'object', additionalProperties: false, required: ['success'],
    description: 'End a runner VM (one made with `runner`): with success true its cache copies stop cleanly and become the caches\' next versions; otherwise they are discarded. Then the VM is deleted.',
    properties: { success: { type: 'boolean' } },
  },
  'PATCH /v1/sandboxes/{id}/env': {
    type: 'object',
    required: ['env'],
    properties: {
      env: {
        type: 'object',
        additionalProperties: { type: ['string', 'null'] },
        description:
          "Environment variables to MERGE into the sandbox. A null value removes that key; keys not mentioned are left untouched. Applies on the sandbox's next COLD BOOT — a running guest keeps the environment it was exec'd with. Values are never echoed back; the response returns key names only.",
      },
    },
  },
  'POST /v1/sandboxes/{id}/run-code': {
    type: 'object',
    properties: {
      code: { type: 'string', description: 'At most 1 MiB; at most 64 KiB with a context.' },
      lang: { type: 'string', enum: ['python', 'bash', 'node', 'sh'] },
      timeout_ms: { type: 'integer', minimum: 100, maximum: 300000 },
      context: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,63}$', description: 'Run in this named Python interpreter, which keeps variables, imports and loaded data between calls. Started on first use; at most 8 per sandbox (409 too_many_contexts). Python only (400 context_requires_python).' },
      reset: { type: 'boolean', description: 'Start the context\'s interpreter fresh before this cell.' },
    },
    required: ['code'],
  },
  'POST /v1/sandboxes/{id}/expose': {
    type: 'object',
    description: 'A browser\'s sandbox exposes no port through the sandbox API, for any key: 403 browser_sandbox_expose_refused. Reach a browser through its CDP URL (POST /v1/browsers/{id}/cdp-url) or a live link.',
    properties: {
      port: { type: 'integer', minimum: 1, maximum: 65535 },
      public: { type: 'boolean', default: false, description: 'http: serve without a preview token. tcp: always true; false is refused.' },
      ttl_seconds: { type: 'integer', minimum: 1, maximum: 31536000, description: 'http private exposures: token lifetime (default 1 day).' },
      protocol: {
        type: 'string', enum: ['http', 'tcp'], default: 'http',
        description: '`http`: a preview URL routed by Host (HTTP and WebSocket). `tcp`: raw TCP (game servers, databases, SSH) on a dedicated public port of the region\'s control plane — connect to `host:public_port`. A tcp exposure is always public.',
      },
      proxy_protocol: {
        type: 'boolean',
        description: 'tcp only: the guest receives a HAProxy PROXY v1 line with the client address before the first byte, so it sees the real player IP instead of the host (Paper `proxies.proxy-protocol`, Velocity `haproxy-protocol`). Only enable it for a server that expects the line.',
      },
      direct: {
        type: 'boolean',
        description: 'tcp only: also accept connections on the same `public_port` of the host that runs the sandbox, returned as `direct_url`. One hop and no control plane in the byte path, for latency-sensitive clients such as games. The region address (`host:public_port`) keeps working and stays stable; the direct address follows the host and changes if the sandbox moves, so re-read it after a migration.',
      },
    },
    required: ['port'],
  },
  // Declarative set-REPLACE, not a merge: the body is the complete new set, and
  // `{"secrets": []}` detaches everything. The diff is computed server-side on
  // (secret, alias, header) in ONE transaction with ONE epoch bump, so
  // re-sending an unchanged set is a genuine no-op rather than a re-mint that
  // forces every armed host to re-lease.
  'PUT /v1/sandboxes/{id}/secrets': {
    type: 'object',
    description: 'Make the attached set be exactly this. Requires the `secrets:use` scope — a `sandbox:<id>` key (the credential handed to the agent INSIDE the box) carries neither `*` nor `secrets:*`, so a sandbox can never arm itself.',
    properties: {
      secrets: { type: 'array', maxItems: 16, items: ref('SecretAttach') },
    },
    required: ['secrets'],
  },
  'POST /v1/secrets': {
    type: 'object',
    properties: {
      name: { type: 'string' },
      description: { type: 'string', maxLength: 500 },
      value: {
        type: 'string', maxLength: 4096,
        description: 'The credential. Write-only: no endpoint ever returns it. Printable ASCII, space or tab only (it is written verbatim into a request header).',
      },
      allow: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 32, description: 'Exact hostnames. No wildcards.' },
      headers: {
        type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 16,
        description: 'Required in header mode. Placeholder mode defaults to ["authorization", "x-api-key"].',
      },
      on_echo: { type: 'string', enum: ['block', 'redact'], default: 'block' },
      mode: {
        type: 'string', enum: ['header', 'placeholder'], default: 'header',
        description: 'See Secret.mode. In placeholder mode store the bare credential: the client writes the scheme, and a value starting with Bearer/Basic/token/Bot is refused (value_has_scheme).',
      },
    },
    required: ['name', 'value', 'allow'],
  },
  'PATCH /v1/secrets/{id}': {
    type: 'object',
    description:
      'name/description are metadata. Editing allow/headers/on_echo requires the `secrets:use` scope IN ADDITION to `secrets:write` ' +
      '(widening the allowlist to a destination you control discloses the value) and transparently mints a new version.',
    properties: {
      name: { type: 'string' },
      description: { type: ['string', 'null'] },
      allow: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 32 },
      headers: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 16 },
      on_echo: { type: 'string', enum: ['block', 'redact'] },
    },
  },
  'POST /v1/secrets/{id}/versions': {
    type: 'object',
    description: 'Rotate: a new value at gen+1. Routing and bindings are untouched.',
    properties: { value: { type: 'string', maxLength: 4096 } },
    required: ['value'],
  },
  // Naming the secret is a real one-of, expressed as a two-variant body rather
  // than left to prose: `secret_id` (the id) or `secret` (the name). Written as
  // two WHOLE variants so codegen emits a usable union — sibling `properties` +
  // a bare `anyOf: [{required:[…]}]` degrades to `unknown` in the generated TS.
  //
  // `anyOf`, not `oneOf`: the handler resolves `secret_id ?? secret`, so a body
  // carrying both is accepted (the id wins) and `oneOf` — exactly one variant —
  // would reject a request the server honours. What is actually required is that
  // AT LEAST one of the two is present.
  'POST /v1/secrets/bindings': (() => {
    const base = (secretKey: 'secret_id' | 'secret'): JSON => ({
      type: 'object',
      properties: {
        sandbox_id: { type: 'string' },
        alias: { type: 'string', description: 'Key this binding is addressed by: ^[A-Za-z_][A-Za-z0-9_-]{0,63}$. `env_name` is the same field under its older spelling — send either; two that disagree are a 400.' },
        [secretKey]: secretKey === 'secret_id'
          ? { type: 'string', description: 'Secret id (sec_…). Wins if `secret` is sent too.' }
          : { type: 'string', description: 'Secret NAME — the alternative to `secret_id`.' },
      },
      required: ['sandbox_id', 'alias', secretKey],
    });
    return {
      description: 'Authorize one sandbox to spend one secret. Requires the `secrets:use` scope. '
        + 'Name the secret with EITHER `secret_id` (its id) OR `secret` (its name); at least one is required. '
        + 'For a set you re-send on every deploy, prefer PUT /v1/sandboxes/{id}/secrets: it diffs against '
        + 'what is attached instead of making the caller compute the difference.',
      anyOf: [base('secret_id'), base('secret')],
    };
  })(),
  'POST /v1/webhooks': {
    type: 'object',
    properties: {
      url: { type: 'string', format: 'uri', description: 'HTTPS destination URL for signed webhook deliveries.' },
      secret: { type: 'string', minLength: 16, description: 'HMAC-SHA256 signing secret (at least 16 chars; auto-generated if omitted).' },
      events: { type: 'array', items: { type: 'string' }, default: ['*'], description: 'Event types to subscribe to (default ["*"] for all events).' },
    },
    required: ['url'],
  },
  'PATCH /v1/webhooks/{id}': {
    type: 'object',
    properties: {
      enabled: { type: 'boolean' },
      url: { type: 'string', format: 'uri' },
      events: { type: 'array', items: { type: 'string' } },
    },
  },
  'PUT /v1/billing/limits': {
    type: 'object',
    description: 'Set or clear the organization monthly spend cap and soft alert threshold. Omit a field to leave it unchanged; pass null to clear it.',
    properties: {
      usage_limit_usd: { type: ['number', 'null'], exclusiveMinimum: 0, description: 'Hard monthly spend cap in USD (null clears).' },
      usage_alert_usd: { type: ['number', 'null'], minimum: 0, description: 'Soft alert threshold in USD; must sit below usage_limit_usd when both are set (null clears).' },
    },
  },
  'PUT /v1/billing/user-limits/{userId}': {
    type: 'object',
    properties: {
      limit_usd: { type: ['number', 'null'], exclusiveMinimum: 0, description: 'Per-member monthly spend cap in USD (null clears).' },
    },
    required: ['limit_usd'],
  },
  'POST /v1/billing/auto-topup': {
    type: 'object',
    properties: {
      enabled: { type: 'boolean' },
      threshold_usd: { type: ['number', 'null'], minimum: 0, description: 'Trigger an automatic top-up when balance drops below this USD amount.' },
      target_usd: { type: ['number', 'null'], minimum: 0, description: 'Target USD balance to bring the account back up to.' },
      amount_usd: { type: ['number', 'null'], exclusiveMinimum: 0, description: 'Legacy top-up delta in USD (prefer target_usd).' },
    },
    required: ['enabled'],
  },
  'POST /v1/templates/from-image': {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Lowercase template name ([a-z0-9][a-z0-9._-]*).' },
      image: { type: 'string', description: 'OCI container image reference.' },
      version: { type: 'string', default: '1.0.0' },
      entrypoint: { type: 'array', items: { type: 'string' } },
      default_cpu: { type: 'integer', minimum: 1, maximum: 16 },
      default_ram_mb: { type: 'integer', minimum: 128, maximum: 32768 },
      default_disk_gb: { type: 'integer', minimum: 1, maximum: 100 },
      region: { type: 'string' },
    },
    required: ['name', 'image'],
  },
  'POST /v1/templates/from-spec': {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Lowercase template name ([a-z0-9][a-z0-9._-]*).' },
      base_image: { type: 'string', description: 'Base OCI image reference.' },
      version: { type: 'string', default: '1.0.0' },
      steps: { type: 'array', items: { type: 'object' }, description: 'Declarative build steps (run, copy, env, workdir, etc.).' },
      default_cpu: { type: 'integer', minimum: 1, maximum: 16 },
      default_ram_mb: { type: 'integer', minimum: 128, maximum: 32768 },
      default_disk_gb: { type: 'integer', minimum: 1, maximum: 100 },
      region: { type: 'string' },
    },
    required: ['name', 'base_image'],
  },
  'POST /v1/templates/from-build/presign': {
    type: 'object',
    properties: {
      region: { type: 'string', description: 'Target build region (optional; defaults to home region).' },
    },
  },
  'POST /v1/templates/from-build': {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Lowercase template name ([a-z0-9][a-z0-9._-]*).' },
      context_s3_key: { type: 'string', description: 'Build context key returned by POST /v1/templates/from-build/presign.' },
      dockerfile: { type: 'string', default: 'Dockerfile' },
      version: { type: 'string', default: '1.0.0' },
      region: { type: 'string' },
    },
    required: ['name', 'context_s3_key'],
  },
  'POST /v1/templates/from-patch': {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Lowercase template name ([a-z0-9][a-z0-9._-]*).' },
      source_template_name: { type: 'string', description: 'Ready CAS-chunked source template to patch.' },
      files: {
        type: 'array',
        minItems: 1,
        maxItems: 32,
        items: {
          type: 'object',
          properties: {
            s3_key: { type: 'string', description: 'Key uploaded via /from-build/presign.' },
            guest_path: { type: 'string', description: 'Clean absolute path inside the guest rootfs.' },
            mode: { type: 'integer', minimum: 0, maximum: 65535 },
          },
          required: ['s3_key', 'guest_path'],
        },
      },
    },
    required: ['name', 'source_template_name', 'files'],
  },
  'POST /v1/templates/{id}/derive': {
    type: 'object',
    properties: {
      name: { type: 'string', minLength: 1, maxLength: 128 },
      capture_condition: { type: 'object' },
      capture_env: { type: 'object', additionalProperties: { type: 'string' } },
      default_cpu: { type: 'integer', minimum: 1, maximum: 16 },
      default_ram_mb: { type: 'integer', minimum: 128, maximum: 32768 },
      default_disk_gb: { type: 'integer', minimum: 1, maximum: 100 },
    },
    required: ['name'],
  },
  'PATCH /v1/templates/{id}': {
    type: 'object',
    properties: {
      version: { type: 'string', minLength: 1, maxLength: 64 },
      default_cpu: { type: 'integer', minimum: 1, maximum: 16 },
      default_ram_mb: { type: 'integer', minimum: 128, maximum: 32768 },
      default_disk_gb: { type: 'integer', minimum: 1, maximum: 100 },
      ready_cmd: { type: ['string', 'null'] },
      entrypoint: { oneOf: [{ type: 'array', items: { type: 'string' } }, { type: 'null' }] },
    },
  },
  'POST /v1/sandboxes/{id}/files/replace': {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Directory or file path inside the sandbox.' },
      find: { type: 'string', minLength: 1, description: 'Extended regular expression to match (sed -E).' },
      replace: { type: 'string', description: 'Replacement text.' },
      glob: { type: 'string', default: '*', description: 'Filename glob filter (find -name).' },
    },
    required: ['path', 'find', 'replace'],
  },
  'POST /v1/sandboxes/{id}/ssh-keys': {
    type: 'object',
    properties: {
      keys: { type: 'array', minItems: 1, items: { type: 'string' }, description: 'SSH public keys to write to /root/.ssh/authorized_keys.' },
    },
    required: ['keys'],
  },
  'POST /v1/sandboxes/{id}/resize': {
    type: 'object',
    description: 'Provide at least one of cpu, ram_mb, disk_gb, or disk_autogrow_max_gb.',
    properties: {
      cpu: { type: 'integer', minimum: 1, maximum: 64, description: 'At most 16, or up to 64 (within your plan) for a sandbox with GPUs.' },
      ram_mb: { type: 'integer', minimum: 128, maximum: 262144, description: 'At most 32768, or up to 65536 (within your plan) when the root disk is a volume, or up to 262144 for a sandbox with GPUs.' },
      disk_gb: { type: 'integer', minimum: 1 },
      disk_autogrow_max_gb: { type: 'integer', minimum: 0 },
    },
  },
  'POST /v1/sandboxes/{id}/restore': {
    type: 'object',
    properties: {
      snapshot_id: { type: 'string', description: 'Snapshot ID to restore (defaults to latest snapshot).' },
    },
  },
  'POST /v1/sandboxes/from-snapshot': {
    type: 'object',
    properties: {
      snapshot_id: { type: 'string', minLength: 1, maxLength: 64, description: 'User snapshot ID to boot a new sandbox from.' },
    },
    required: ['snapshot_id'],
  },
  'POST /v1/volumes/s3-credentials': {
    type: 'object',
    description: 'Call it with the API key the credentials act as. Without volume: that key\'s own credentials, for every volume it may reach. With volume: a credential for that one volume, which stops working when it expires, when the API key is revoked or when the volume is deleted. Every other field needs volume (400 otherwise).',
    properties: {
      volume: { type: 'string', description: 'The volume (name or id) the credential is for.' },
      prefix: { type: 'string', maxLength: 1024, description: 'The credential reaches only keys that start with this, with no leading "/". Default: the whole volume.' },
      access: { type: 'string', enum: ['read', 'read-write'], default: 'read', description: 'What the credential may do. read-write needs an API key that may write volumes (403 otherwise).' },
      ttl_seconds: { type: 'integer', minimum: 60, maximum: 604800, default: 3600, description: 'How long the credential lives, in seconds. At most 7 days.' },
      max_object_bytes: { type: 'integer', minimum: 1, description: 'The largest object a write may have, in bytes.' },
      content_types: { type: 'array', items: { type: 'string' }, description: 'The Content-Types a write may have: type/subtype, type/* or */*.' },
      read_only_keys: { type: 'array', minItems: 1, items: { type: 'string' }, description: 'Exact file keys the credential may read (GET and HEAD) and never change, inside prefix or outside it. At most 1024 bytes as JSON. It also refuses a write, copy, delete or upload to a folder that holds one of them. The access_key_id then starts with PTV2 instead of PTV1.' },
    },
  },
  'PUT /v1/volumes/{v}/s3-config': {
    type: 'object',
    description: 'Replaces the volume\'s S3 CORS, lifecycle, and upload settings.',
    properties: {
      cors: { type: 'array', items: { type: 'object' } },
      lifecycle: { type: 'array', items: { type: 'object' } },
      upload: { type: 'object' },
    },
  },
  'PATCH /v1/volumes/{v}/s3-config': {
    type: 'object',
    description: 'Updates one or more S3 config sections (cors, lifecycle, upload); pass null for a section to clear it.',
    properties: {
      cors: { oneOf: [{ type: 'array', items: { type: 'object' } }, { type: 'null' }] },
      lifecycle: { oneOf: [{ type: 'array', items: { type: 'object' } }, { type: 'null' }] },
      upload: { oneOf: [{ type: 'object' }, { type: 'null' }] },
    },
  },
};
// web_bot_auth on a browser create also takes one of the organization's own keys (browsers/signingKeys.ts).
(REQUEST_BODIES['POST /v1/browsers'].properties as Record<string, JSON>).web_bot_auth = {
  oneOf: [
    { type: 'boolean', description: 'true: sign under the platform\'s key. 400 web_bot_auth_unavailable when the installation has none.' },
    {
      type: 'object', title: 'BrowserWebBotAuthKey', additionalProperties: false,
      properties: { key_id: { type: 'string', description: 'One of your organization\'s signing keys (GET /v1/browsers/signing-keys).' } },
      required: ['key_id'],
    },
  ],
  default: false,
  description: 'Sign every http(s) request the browser sends with an HTTP Message Signature (RFC 9421, Web Bot Auth), so sites that verify signed agents can recognise it. '
    + 'true signs under the platform\'s key (listed at /.well-known/http-message-signatures-directory); { key_id } under one of your organization\'s own keys. '
    + 'An unknown key is a 404 signing_key_not_found; a retired one, 409 signing_key_retired.',
};

/** Media-type exceptions to the default JSON overlay. Keeping these keyed in
 * the same live-route namespace makes generated clients honest without
 * hard-coding endpoint paths in the generator. */
export const REQUEST_MEDIA_TYPES: Record<string, string> = {
  'POST /v1/browsers/{id}/uploads': 'application/octet-stream',
  'POST /v1/browsers/extensions': 'application/octet-stream',
  'POST /v1/workers/{name}/versions': 'multipart/form-data',
  'PUT /v1/volumes/{v}/files/content': 'application/octet-stream',
  'PUT /v1/volumes/{v}/files/upload/{uploadId}/blocks/{sha}': 'application/octet-stream',
  'PUT /v1/browsers/profiles/{id}/archive': 'application/zstd',
};

export const RESPONSE_MEDIA_TYPES: Record<string, Record<string, string>> = {
  'GET /v1/browsers/{id}/downloads/{name}': { '200': 'application/octet-stream' },
  'GET /v1/volumes/{v}/files/content': { '200': 'application/octet-stream', '206': 'application/octet-stream' },
  'GET /v1/browsers/profiles/{id}/archive': { '200': 'application/zstd' },
};

/** A list over several regions (regionFanout.ts mergeRows) names those missing from it, in its body and in a header. */
const mergedRegions = (what: string): JSON => ({
  type: 'object',
  description: 'Present when other regions were asked (an organization enabled for several regions, or ?regions=all): '
    + 'rows, total and has_more then cover every region that answered. A region in `unavailable` gave no usable answer, so its '
    + `${what} are missing from this page; the x-pt-unavailable-regions header names the same regions.`,
  properties: {
    asked: { type: 'array', items: { type: 'string' }, description: 'The other regions asked, besides the one that served the request.' },
    unavailable: {
      type: 'array',
      items: { type: 'object', properties: { region: { type: 'string' }, error: { type: 'string' } }, required: ['region', 'error'] },
    },
  },
  required: ['asked', 'unavailable'],
});
const UNAVAILABLE_REGIONS: Record<string, JSON> = { 'x-pt-unavailable-regions': {
  schema: { type: 'string' },
  description: 'The regions missing from this list, comma-separated. Absent when every region asked gave a usable answer.',
} };

/** A response's other media types (a query parameter picks one) and its headers. */
export const RESPONSE_ALSO: Record<string, Record<string, { content?: Record<string, { schema: JSON }>; headers: Record<string, JSON> }>> = {
  'GET /v1/browsers': { '200': { headers: UNAVAILABLE_REGIONS } },
  'GET /v1/sandboxes': { '200': { headers: UNAVAILABLE_REGIONS } },
  'GET /v1/runners/jobs/{id}/logs': { '200': {
    content: { 'text/plain': { schema: { type: 'string', description: 'With `format=text`: the bare log.' } } },
    headers: {
      'x-log-kept': { description: 'With `format=text`: the part of the log the answer holds.', schema: { type: 'string', enum: ['all', 'head', 'tail'] } },
      'x-log-truncated': { description: 'With `format=text`: `true` when the log is longer than the answer; absent when it is whole.', schema: { type: 'string', enum: ['true'] } },
      'content-disposition': { description: 'With `format=text`: a file name for the log, shown inline.', schema: { type: 'string' } },
    },
  } },
};

// ── responses: "METHOD path" -> { status -> schema } ──
/** A list that comes in pages to who asks for one, and as plain rows, the newest `max`, to who does not (api/apps.ts pageAsked). */
const paged = (name: string, items: JSON, max: number, description: string): Record<string, JSON> => ({
  '200': { description, oneOf: [
    { type: 'array', maxItems: max, items, description: 'Without `limit` and `cursor`: the newest alone, and no word of whether there are more.' },
    { type: 'object', description: 'With either of them.', properties: {
      [name]: { type: 'array', maxItems: max, items }, next_cursor: { type: ['string', 'null'], description: 'Ask with it for the next page; null on the last.' },
    }, required: [name, 'next_cursor'] },
  ] },
  '400': { ...ref('ApiError'), description: 'The cursor is not one that this list gave.' },
});
/** An answer that has no `code` when it is the thing in the path that is not there. */
const noSuch = (what: string): JSON => ({ type: 'object', description: `There is no such ${what}.`, properties: { error: { type: 'string' }, code: { type: 'string' } }, required: ['error'] });
const NO_PROJECT: JSON = { ...ref('ApiError'), description: '`project_not_found`' };
const MADE_FROM_TEMPLATE: JSON = { allOf: [ref('AppMutation'), { type: 'object', properties: { generated: { type: 'object', description: 'What was made up for this app. It is in this answer and in no other.', properties: {
  env: { type: 'object', additionalProperties: { type: 'string' } }, access_secret: { type: 'string', description: 'Its password or token, when none was sent and it is not public.' },
}, required: ['env'] } }, required: ['generated'] }] };
const LOG_TARGETS_OFF = { ...ref('ApiError'), description: '`telemetry_off`: the logs of apps are not read here, so none can be sent. Also: no such log target, or no such app.' } as JSON;
/** How the routes that read an app's saved logs and metrics refuse. */
const OBSERVE_REFUSALS: Record<string, JSON> = {
  '400': { ...ref('ApiError'), description: 'A parameter is wrong or not known; `too_broad`: more than can be read at once, ask for a shorter time.' } as JSON,
  '404': { ...ref('ApiError'), description: '`telemetry_off`: this installation keeps none. Also: no such app.' } as JSON,
  '429': { ...ref('ApiError'), description: '`rate_limited`: wait as long as Retry-After says.' } as JSON,
  '503': { ...ref('ApiError'), description: '`telemetry_unavailable`: not available right now, ask again.' } as JSON,
};
const TELEMETRY_AMOUNT: JSON = { type: 'object', properties: { rows: { type: 'integer' }, bytes: { type: 'integer', description: 'As JSON, with the names of its fields.' } }, required: ['rows', 'bytes'] };
const TELEMETRY_UNCERTAIN: JSON = { type: ['string', 'null'], format: 'date-time', description: 'Some were lost, last at this time, and nobody can say of which app or minute: any count of a time before it can be too low. Null: none were.' };
const TELEMETRY_MISSING: JSON = { type: 'array', description: 'When some were left out, whatever the reason, the oldest first. What is counted there is too low, and a zero says nothing. Outside of them a zero is a zero. At most 100: past that the closest are one, with the time between them.', items: { type: 'object', properties: {
  since: { type: 'string', format: 'date-time' }, until: { type: 'string', format: 'date-time' },
}, required: ['since', 'until'] } };
const APP_QUEUED: JSON = { type: 'object', description: 'It is queued.', properties: {
  queued: { type: 'boolean', enum: [true] }, deployment: ref('AppDeploymentRef'),
  rolling_back_to: { type: 'integer', description: 'Of a rollback: the number of the release that it brings back.' },
  release_cmd_may_have_run: { type: 'boolean', enum: [true], description: 'Of a rollback: it ended a release whose release command had been sent, and may have run.' },
}, required: ['queued', 'deployment'] };
const APP_OP_VM: Record<string, JSON> = { sandbox: { type: ['object', 'null'], additionalProperties: true, description: 'What a VM of it answered, as the same route of a sandbox does. null: it has none, or it was that already.' } };
const appOp = (op: string, more: Record<string, JSON>, required: string[]): JSON => ({ type: 'object', properties: {
  id: { type: 'string' }, op: { type: 'string', enum: [op] }, state: { type: ['string', 'null'], description: 'The app\'s, now.' }, ...more,
}, required: ['id', 'op', 'state', ...required] });
const DOMAIN_FIELDS = (COMPONENTS.AppCustomDomain as { properties: Record<string, JSON> }).properties;
const DNS_REFUSAL: JSON = { type: 'object', properties: {
  error: { type: 'string' }, code: { type: 'string', enum: ['txt_missing', 'dns_not_pointed', 'dns_timeout'] },
  details: { type: 'object', description: 'What was found, at most 10 of each.', properties: {
    txt_found: { type: 'array', items: { type: 'string' } }, cname_found: { type: 'array', items: { type: 'string' } }, addresses_found: { type: 'array', items: { type: 'string' } },
  }, required: ['txt_found', 'cname_found', 'addresses_found'] },
  status: DOMAIN_FIELDS.status!, failing_since: DOMAIN_FIELDS.failing_since!, dns_instructions: DOMAIN_FIELDS.dns_instructions!,
}, required: ['error', 'code', 'details', 'status', 'failing_since', 'dns_instructions'] };
const APP_LOG_LINE: JSON = { type: 'object', properties: {
  id: { type: 'string', description: 'The same for one line however often it is asked for.' },
  t: { type: 'string', format: 'date-time', description: 'When it was read from the VM, usually within seconds of being printed.' },
  level: { type: 'string', enum: ['info', 'warn', 'error'], description: 'As the line says it; one that says nothing is info.' },
  source: { type: 'string', enum: ['app', 'platform'], description: '`platform`: said about the app, not printed by it.' },
  text: { type: 'string' },
  vm: { type: ['string', 'null'], description: 'Null when it is about the app and not one VM.' },
  release: { type: ['integer', 'null'], description: 'The release\'s number.' },
  trace: { type: ['string', 'null'] },
  cut: { type: 'integer', description: 'Bytes left out at the end of a line too long to keep.' },
}, required: ['id', 't', 'level', 'source', 'text', 'vm', 'release', 'trace', 'cut'] };

const APP_TRACE: JSON = { type: 'object', properties: {
  id: { type: 'string', description: 'Its trace, 32 hex digits. One trace can hold several requests of an app; `t` tells them apart.' },
  t: { type: 'string', format: 'date-time', description: 'When it began, by the app\'s clock, with microseconds.' },
  span: { type: 'string', description: 'Its span, 16 hex digits; of a partial one, the first step that came. What to open the trace at.' },
  name: { type: ['string', 'null'] },
  route: { type: ['string', 'null'], description: 'As the app\'s framework names it, like `GET /users/:id`. Null where it does not.' },
  status: { type: ['integer', 'null'], description: 'Its HTTP status.' },
  ms: { type: ['number', 'null'] },
  error: { type: 'boolean', description: 'The app said it failed, or answered 500 or more.' },
  spans: { type: 'integer', description: 'Steps of the whole trace that are here, itself included.' },
  vm: { type: 'string' }, release: { type: 'integer', description: 'The release\'s number. Of a VM that a rollback took over while it ran, what it sent in the first 30 seconds can have the number of the release before.' },
  partial: { type: 'boolean', description: 'Said of the trace, not of one request: steps of it came and no request of it did. That is not over, or its VM ended first. `name`, `route`, `status` and `ms` are null, and `t`, `span`, `vm` and `release` are those of its first step. A trace that holds one request that came and one that did not is not partial.' },
  incomplete: { type: 'boolean', description: 'Said of the trace: spans of the app were left out while this one came in, as `sampled` or `capped` says, and some can have been its own.' },
}, required: ['id', 't', 'span', 'name', 'route', 'status', 'ms', 'error', 'spans', 'vm', 'release', 'partial', 'incomplete'] };

const APP_SPAN: JSON = { type: 'object', properties: {
  id: { type: 'string', description: '16 hex digits.' },
  parent: { type: ['string', 'null'], description: 'The span that called it. Null when that one is not in this answer.' },
  name: { type: 'string' }, kind: { type: 'string', enum: ['internal', 'server', 'client', 'producer', 'consumer'] },
  start_ms: { type: 'number', description: 'Milliseconds since 1970, with a fraction.' }, ms: { type: 'number' },
  error: { type: 'boolean' }, message: { type: ['string', 'null'], description: 'What the app said of the error.' },
  attributes: { type: 'object', additionalProperties: { type: 'string' } },
  events: { type: 'array', items: { type: 'object', properties: {
    at_ms: { type: 'number' }, name: { type: 'string' }, attributes: { type: 'object', additionalProperties: { type: 'string' } },
  }, required: ['at_ms', 'name', 'attributes'] } },
  entry: { type: 'boolean', description: 'A request the app served; the others are steps.' },
  vm: { type: 'string' }, release: { type: 'integer', description: 'The release\'s number.' },
}, required: ['id', 'parent', 'name', 'kind', 'start_ms', 'ms', 'error', 'message', 'attributes', 'events', 'entry', 'vm', 'release'] };

export const RESPONSES: Record<string, Record<string, JSON>> = {
  'POST /v1/browsers': {
    '201': ref('BrowserWithCdpUrl'), '200': ref('BrowserWithCdpUrl'),
    '422': { ...ref('ApiError'), description: 'start_url_failed: the start tab could not open start_url (Chromium\'s net::ERR_ reason, or no commit within 30 s); the browser was cleaned up.' } as JSON,
  },
  'GET /v1/browsers': {
    '200': {
      type: 'object',
      properties: {
        rows: { type: 'array', items: ref('Browser') }, total: { type: 'integer' }, has_more: { type: 'boolean' },
        regions: mergedRegions('browsers'),
      },
      required: ['rows', 'total', 'has_more'],
    },
  },
  'GET /v1/browsers/{id}': {
    '200': {
      allOf: [ref('Browser'), {
        type: 'object',
        properties: { handoff: { oneOf: [ref('BrowserHandoff'), { type: 'null' }], description: 'The active handoff, or the last one to end; null when none.' } },
        required: ['handoff'],
      }],
    },
  },
  'POST /v1/browsers/{id}/pause': { '200': ref('Browser') },
  'POST /v1/browsers/{id}/captcha/solve': {
    '200': {
      type: 'object',
      properties: {
        captchas: {
          type: 'array',
          description: 'One entry per CAPTCHA the pass found open: outcome solved (billed) or failed (free, with its code).',
          items: {
            type: 'object',
            properties: {
              type: { type: 'string' }, url: { type: 'string' }, outcome: { type: 'string', enum: ['solved', 'passed', 'failed'] },
              code: { type: 'string' }, ms: { type: 'integer' }, solve_id: { type: 'string' },
              token: { type: 'string', description: 'reCAPTCHA v3 only: the token, for the site\'s own call.' },
            },
          },
        },
      },
      required: ['captchas'],
    },
  },
  'GET /v1/browsers/{id}/captcha': {
    '200': {
      type: 'object',
      properties: {
        settings: ref('BrowserCaptcha'),
        totals: {
          type: 'object',
          properties: {
            solved: { type: 'integer' }, passed: { type: 'integer' }, failed: { type: 'integer' }, pending: { type: 'integer' },
            spend_usd: { type: 'number', description: 'What the solved ones cost, USD.' },
            exit_moves: { type: 'integer', description: 'Times the ladder moved (or tried to move) this browser to another exit because a site kept rejecting it. Free.' },
          },
          required: ['solved', 'passed', 'failed', 'pending', 'spend_usd', 'exit_moves'],
        },
        solves: { type: 'array', items: ref('BrowserCaptchaSolve'), description: 'Newest first (?limit=, at most 200).' },
      },
      required: ['settings', 'totals', 'solves'],
    },
  },
  'GET /v1/browsers/{id}/recordings': {
    '200': {
      type: 'object',
      properties: {
        rows: { type: 'array', items: ref('BrowserRecording'), description: 'Newest first. ?before=<a started_at> pages back; ?limit (1-200, default 50).' },
        has_more: { type: 'boolean' },
      },
      required: ['rows', 'has_more'],
    },
  },
  'GET /v1/browsers/{id}/recordings/{rid}': {
    '200': {
      allOf: [ref('BrowserRecording'), {
        type: 'object',
        properties: {
          url: {
            type: ['string', 'null'],
            description: 'The MP4, playable without a credential until url_expires_at: give it to a <video> element or download it (add &download=1 for an attachment). '
              + 'Byte ranges are served, so a player seeks without reading the whole file. null until anything of the recording is stored.',
          },
          url_expires_at: { type: ['string', 'null'] },
        },
        required: ['url', 'url_expires_at'],
      }],
    },
  },
  'DELETE /v1/browsers/{id}/recordings/{rid}': {
    '200': { type: 'object', properties: { id: { type: 'string' }, deleted: { type: 'boolean', enum: [true] } }, required: ['id', 'deleted'] },
  },
  'POST /v1/browsers/{id}/resume': { '200': ref('BrowserWithCdpUrl') },
  'POST /v1/browsers/{id}/cdp-url': { '200': ref('BrowserCdpUrl') },
  'POST /v1/browsers/{id}/live-url': { '200': ref('BrowserLiveUrl') },
  'DELETE /v1/browsers/{id}/live-url/{link}': {
    '200': { type: 'object', properties: { id: { type: 'string' }, revoked: { type: 'boolean', enum: [true] } }, required: ['id', 'revoked'] },
  },
  'POST /v1/browsers/{id}/handoff': {
    '200': { allOf: [ref('BrowserLiveUrl'), { type: 'object', properties: { handoff: ref('BrowserHandoff') }, required: ['handoff'] }] },
  },
  'POST /v1/browsers/{id}/handoff/complete': {
    '200': { type: 'object', properties: { handoff: ref('BrowserHandoff') }, required: ['handoff'] },
  },
  'GET /v1/browsers/{id}/downloads': { '200': ref('BrowserDownloads') },
  'GET /v1/browsers/{id}/downloads/{name}': { '200': { type: 'string', format: 'binary', description: 'The file, whole, as an attachment (Content-Type from its name).' } },
  'DELETE /v1/browsers/{id}/downloads/{name}': {
    '200': {
      type: 'object',
      description: 'deleted: the file is gone. cancelled: no file had that name, and this many running downloads of that name were cancelled.',
      properties: { name: { type: 'string' }, deleted: { type: 'boolean', enum: [true] }, cancelled: { type: 'integer', minimum: 1 } },
      required: ['name'],
    },
  },
  'GET /v1/browsers/{id}/uploads': { '200': ref('BrowserUploads') },
  'POST /v1/browsers/{id}/uploads': { '201': ref('BrowserUpload') },
  'DELETE /v1/browsers/{id}/uploads/{name}': {
    '200': { type: 'object', properties: { name: { type: 'string' }, deleted: { type: 'boolean', enum: [true] } }, required: ['name', 'deleted'] },
  },
  'POST /v1/browsers/{id}/save-profile': {
    '200': ref('BrowserProfile'),
    '409': {
      type: 'object', required: ['error', 'code'],
      description: 'code browser_not_running: save from a running browser. code profile_save_refused: the cookie jar is short of require_origins or min_cookies; the profile was not written.',
      properties: {
        error: { type: 'string' }, code: { type: 'string' },
        missing_origins: { type: 'array', items: { type: 'string' }, description: 'profile_save_refused: the origins of require_origins the jar is short of; empty when min_cookies alone counted the whole jar. Never a cookie\'s name or value.' },
        cookie_count: { type: 'integer', description: 'profile_save_refused: the cookies the jar held.' },
      },
    },
  },
  'POST /v1/browsers/{id}/load-profile': { '200': ref('BrowserProfile') },
  'DELETE /v1/browsers/profiles/{id}/lease': { '200': ref('BrowserProfile') },
  'POST /v1/browsers/profiles': {
    '201': ref('BrowserProfile'),
    '200': { ...ref('BrowserProfile'), description: 'The external_id named a profile the organization already has: that profile, as it is, with `created: false`.' },
  },
  'GET /v1/browsers/profiles': {
    '200': {
      type: 'object',
      properties: { rows: { type: 'array', items: ref('BrowserProfile') }, total: { type: 'integer' }, has_more: { type: 'boolean' } },
      required: ['rows', 'total', 'has_more'],
    },
  },
  'GET /v1/browsers/profiles/{id}': { '200': ref('BrowserProfile') },
  'GET /v1/browsers/profiles/{id}/usage': { '200': ref('BrowserProfileUsage') },
  'PATCH /v1/browsers/profiles/{id}': { '200': ref('BrowserProfile') },
  'DELETE /v1/browsers/profiles/{id}': {
    '200': {
      type: 'object',
      properties: { id: { type: 'string' }, deleted: { type: 'boolean', enum: [true] } },
      required: ['id', 'deleted'],
    },
  },
  'PUT /v1/browsers/profiles/{id}/state': { '200': ref('BrowserProfile') },
  'GET /v1/browsers/profiles/{id}/state': { '200': ref('BrowserStorageState') },
  'PUT /v1/browsers/profiles/{id}/archive': { '200': ref('BrowserProfile') },
  'GET /v1/browsers/profiles/{id}/archive': { '200': { type: 'string', format: 'binary', description: 'The current version\'s tar.zst. 403 profile_sealed for a sealed profile, whatever the key.' } },
  'GET /v1/browsers/profiles/{id}/versions': {
    '200': {
      type: 'object',
      properties: {
        id: { type: 'string' }, format: { type: 'string', enum: ['state', 'full'] },
        current: { type: ['integer', 'null'], description: 'The version a browser loads.' },
        versions: { type: 'array', items: ref('BrowserProfileArchive'), description: 'Newest first: the last 3 saves by default, and the current one.' },
      },
      required: ['id', 'format', 'current', 'versions'],
    },
  },
  'POST /v1/browsers/profiles/{id}/rollback': { '200': ref('BrowserProfile') },
  'DELETE /v1/browsers/{id}': {
    '200': {
      type: 'object',
      properties: {
        id: { type: 'string' },
        status: {
          type: 'string', enum: ['deleted', 'deleting'],
          description: '`deleting`: an organization with instant release is answered before the sandbox goes; a get reads `deleting`, then `deleted`.',
        },
      },
      required: ['id', 'status'],
    },
  },
  'POST /v1/browsers/credentials': { '201': ref('BrowserCredential') },
  'GET /v1/browsers/credentials': {
    '200': {
      type: 'object',
      properties: { rows: { type: 'array', items: ref('BrowserCredential') }, total: { type: 'integer' }, has_more: { type: 'boolean' } },
      required: ['rows', 'total', 'has_more'],
    },
  },
  'GET /v1/browsers/credentials/{id}': { '200': ref('BrowserCredential') },
  'PATCH /v1/browsers/credentials/{id}': { '200': ref('BrowserCredential') },
  'DELETE /v1/browsers/credentials/{id}': {
    '200': { type: 'object', properties: { id: { type: 'string' }, deleted: { type: 'boolean', enum: [true] } }, required: ['id', 'deleted'] },
  },
  'POST /v1/browsers/{id}/credentials': {
    '200': { type: 'object', properties: { id: { type: 'string' }, credential_ids: { type: 'array', items: { type: 'string' } } }, required: ['id', 'credential_ids'] },
  },
  'DELETE /v1/browsers/{id}/credentials/{credential}': {
    '200': { type: 'object', properties: { id: { type: 'string' }, credential_ids: { type: 'array', items: { type: 'string' } } }, required: ['id', 'credential_ids'] },
  },
  'POST /v1/browsers/{id}/login': { '200': ref('BrowserLogin') },
  'POST /v1/browsers/signing-keys': { '201': ref('BrowserSigningKey') },
  'GET /v1/browsers/signing-keys': {
    '200': {
      type: 'object',
      properties: { rows: { type: 'array', items: ref('BrowserSigningKey') }, total: { type: 'integer' }, has_more: { type: 'boolean' } },
      required: ['rows', 'total', 'has_more'],
    },
  },
  'GET /v1/browsers/signing-keys/{id}': { '200': ref('BrowserSigningKey') },
  'POST /v1/browsers/signing-keys/{id}/rotate': { '201': ref('BrowserSigningKey') },
  'POST /v1/browsers/extensions': { '201': ref('BrowserExtension') },
  'GET /v1/browsers/extensions': {
    '200': {
      type: 'object',
      properties: { rows: { type: 'array', items: ref('BrowserExtension') }, total: { type: 'integer' }, has_more: { type: 'boolean' } },
      required: ['rows', 'total', 'has_more'],
    },
  },
  'GET /v1/browsers/extensions/{id}': { '200': ref('BrowserExtension') },
  'DELETE /v1/browsers/extensions/{id}': {
    '200': {
      type: 'object',
      properties: { id: { type: 'string' }, deleted: { type: 'boolean', enum: [true] } },
      required: ['id', 'deleted'],
    },
  },
  'DELETE /v1/browsers/signing-keys/{id}': {
    '200': {
      type: 'object',
      properties: { id: { type: 'string' }, deleted: { type: 'boolean', enum: [true] } },
      required: ['id', 'deleted'],
    },
  },
  'POST /v1/inference/chat/completions': {
    '200': ref('ChatCompletion'),
    '400': ref('InferenceError'),
    '402': ref('InferenceError'),
    '403': ref('InferenceError'),
    '429': ref('InferenceError'),
    '503': ref('InferenceError'),
  },
  'GET /v1/inference/models': { '200': { type: 'object', properties: { object: { type: 'string', enum: ['list'] }, data: { type: 'array', items: ref('InferenceModel') } }, required: ['object', 'data'] } },
  'GET /v1/inference/usage': { '200': ref('InferenceUsage') },
  'GET /v1/billing/events': { '200': ref('BillingEventPage') },
  'GET /v1/billing/volume-usage': { '200': ref('VolumeUsage') },
  'GET /v1/workers': { '200': { type: 'object', properties: { workers: { type: 'array', items: ref('Worker') } }, required: ['workers'] } },
  'GET /v1/workers/{name}': { '200': ref('Worker') },
  'DELETE /v1/workers/{name}': {
    '200': { type: 'object', properties: { name: { type: 'string' }, deleted_objects: { type: 'integer' }, aborted_uploads: { type: 'integer', description: 'Unfinished multipart uploads in the folder, aborted.' } }, required: ['name', 'deleted_objects', 'aborted_uploads'] },
    '409': { type: 'object', description: 'code worker_has_cells: delete its cells first.' },
    '503': { type: 'object', description: 'code delete_not_recorded: the deletion could not be recorded, so nothing more was deleted (deleted_objects says how much already was) and its storage credentials still work; retry. code storage_unconfigured: no object storage.' },
  },
  'POST /v1/workers/{name}/versions': { '201': ref('WorkerVersion') },
  'POST /v1/workers/{name}/activate': { '200': ref('WorkerActivation') },
  'POST /v1/workers/{name}/storage-credentials': { '201': ref('WorkerStorageCredentials') },
  'POST /v1/sandboxes': { '201': ref('SandboxCreated') },
  'POST /v1/sandboxes/{id}/runner/finish': { '200': ref('RunnerFinished'), '502': ref('RunnerFinished') },
  'GET /v1/runners/live': { '200': ref('RunnerLive') },
  'GET /v1/runners/jobs/{id}/logs': { '200': { type: 'object', properties: {
    job_id: { type: 'integer' }, run_id: { type: 'integer' }, repo: { type: 'string' }, name: { type: 'string' },
    conclusion: { type: ['string', 'null'] }, html_url: { type: ['string', 'null'] }, completed_at: { type: ['string', 'null'], format: 'date-time' },
    bytes: { type: 'integer' }, truncated: { type: 'boolean', description: 'True when the log is longer than the answer holds.' },
    kept: { type: 'string', enum: ['all', 'head', 'tail'], description: 'The part of the log `text` holds.' },
    fetched_at: { type: 'string', format: 'date-time' }, text: { type: 'string' },
  }, required: ['job_id', 'run_id', 'repo', 'name', 'bytes', 'truncated', 'kept', 'fetched_at', 'text'] }, '404': ref('ApiError'), '409': ref('ApiError'), '410': ref('ApiError'), '503': ref('ApiError'), '504': ref('ApiError') },
  'GET /v1/runners/caches': { '200': { type: 'object', properties: { caches: { type: 'array', items: ref('RunnerCacheEntry') } }, required: ['caches'] } },
  'DELETE /v1/runners/caches/{tag}': { '200': { type: 'object', properties: { ok: { type: 'boolean' }, tag: { type: 'string' } }, required: ['ok', 'tag'] } },
  'GET /v1/sandboxes/{id}': { '200': ref('SandboxState') },
  'POST /v1/sandboxes/{id}/clone': { '201': ref('SandboxCloneResult') },
  'POST /v1/sandboxes/{id}/fork': { '201': ref('SandboxForkResult') },
  'GET /v1/sandboxes': {
    '200': {
      oneOf: [{
        type: 'object',
        description: 'With `paginated=true`.',
        properties: {
          rows: { type: 'array', items: ref('SandboxState') },
          total: { type: 'integer' },
          offset: { type: 'integer' },
          limit: { type: 'integer' },
          has_more: { type: 'boolean' },
          regions: mergedRegions('sandboxes'),
        },
        required: ['rows', 'total'],
      }, { type: 'array', description: 'Without `paginated`: the rows alone. Only the x-pt-unavailable-regions header says that a region is missing.', items: ref('SandboxState') }],
    },
    '400': ref('ApiError'),
  },
  'POST /v1/apps': {
    '201': ref('AppMutation'),
    '400': { ...ref('ApiError'), description: 'Among others: `bad_source`, `repo_not_found`, `ref_not_found`, `region_unsupported`, `spec_below_minimum`, `access_secret_required`, `port_refused`.' },
    '403': ref('ApiError'),
    '404': noSuch('volume that it names'),
    '409': { ...ref('ApiError'), description: '`slug_taken`, also by an app that another organization deleted in the last 30 days, or by one that has the address of a port. `upload_expired`: upload it again. `update_in_progress`: several VMs cannot be had for some minutes. `several_vms_unsupported`: nor ever, on this installation.' },
    '429': { ...ref('ApiError'), description: '`org_app_quota_exceeded`, or `pool_exceeded` when the organization has no room for so many VMs.' },
    '502': { oneOf: [ref('AppMutation'), ref('ApiError')], description: 'The app of a `wait_for_state=live` whose first release did not go live, or `git_unreachable`: then there is no app.' },
  },
  'GET /v1/apps': paged('apps', ref('AppInfo'), 200, 'The newest first. Without previews of pull requests: those are in GET /v1/apps/{id}/previews.'),
  'PATCH /v1/apps/{id}': {
    '200': { ...ref('AppMutation'), description: 'Also when it was waited for a release that did not go live: `deployment` says so.' },
    '400': { ...ref('ApiError'), description: 'As for a new app. `env_key_not_stored`: a variable to keep is not there. `no_image_login`: there is no login to remove. `previews_need_address`: an app with previews cannot have `access_mode` `none`.' },
    '403': ref('ApiError'),
    '404': noSuch('app, or volume that it names'),
    '409': { ...ref('ApiError'), description: '`app_is_preview`: it follows its pull request. `app_stopped`: it was stopped meanwhile. `source_changed`: its source was, again and again. `previews_unavailable`: it cannot have previews, and `reason` says why. `region_unsupported`: there are none in this region yet. `slug_taken`: another app has the address of its port. `upload_expired`, `update_in_progress`, `several_vms_unsupported`: as for a new app.' },
    '429': { ...ref('ApiError'), description: '`pool_exceeded`: the organization has no room for so many VMs.' },
    '502': { ...ref('ApiError'), description: '`git_unreachable`' },
  },
  'DELETE /v1/apps/{id}': {
    '200': { type: 'object', description: 'It serves nobody from now on, and its VMs go. Its slug stays with the organization for 30 days.', properties: {
      id: { type: 'string' }, state: { type: 'string', enum: ['deleted'] },
      release_cmd_may_have_run: { type: 'boolean', enum: [true], description: 'A release was ended by this after its release command was sent, which may have run.' },
    }, required: ['id', 'state'] },
    '404': noSuch('app'),
  },
  'POST /v1/apps/{id}/stop': {
    '200': { ...appOp('stop', { ...APP_OP_VM, release_cmd_may_have_run: { type: 'boolean', enum: [true], description: 'This ended a release whose release command had been sent, and may have run.' } }, ['sandbox']), description: 'It serves nobody, and no visit wakes it, until it is started or deployed.' },
    '404': noSuch('app'),
    '409': { ...ref('ApiError'), description: '`no_release`: nothing of it serves yet. `app_is_preview`: it follows its pull request.' },
  },
  'POST /v1/apps/{id}/start': {
    '200': appOp('start', APP_OP_VM, ['sandbox']),
    '202': { ...appOp('start', { deployment: ref('AppDeploymentRef') }, ['deployment']), description: 'With a new release: the app was changed while it was stopped, or its VM is gone.' },
    '403': ref('ApiError'),
    '404': noSuch('app'),
    '409': { ...ref('ApiError'), description: '`no_release`, `app_is_preview`: as for a stop. `app_stopped`: it was stopped, or given a new release, meanwhile. `restore_refused`: its release has a release command, and would have to be built again.' },
    default: { ...ref('ApiError'), description: 'None of its VMs could be started, which is told as POST /v1/sandboxes/{id}/start tells it. The app is stopped as it was.' },
  },
  'POST /v1/apps/{id}/restart': {
    '200': { ...appOp('restart', { sandbox: { type: 'null' } }, ['sandbox']), description: 'A static site: it has no process to restart.' },
    '202': { ...appOp('restart', { deployment: { ...ref('AppDeploymentRef'), description: 'Only when it takes a new release, as its VM is gone.' } }, []), description: 'The release that serves is booted again from its disk, one VM after the other. Changes that were made to the app since wait for its next release.' },
    '403': ref('ApiError'),
    '404': noSuch('app'),
    '409': { ...ref('ApiError'), description: '`app_stopped`: start it. The others are as for a start.' },
    default: { ...ref('ApiError'), description: 'Its VM could not be restarted, which is told as the routes of a sandbox tell it.' },
  },
  'POST /v1/apps/{id}/domains': {
    '201': { ...ref('AppCustomDomain'), description: 'It is `pending`: `dns_instructions` says what to set before it is verified.' },
    '400': { ...ref('ApiError'), description: '`invalid_hostname`' },
    '404': noSuch('app'),
    '409': { ...ref('ApiError'), description: '`domain_exists`: this app has it already. `domain_taken`: another app has it, and its DNS still says so. `app_is_preview`: a preview has no domains of its own. `app_has_no_address`: its `access_mode` is `none`.' },
    '429': { ...ref('ApiError'), description: '`domain_limit_exceeded`: an app can have 10.' },
    '503': { ...ref('ApiError'), description: '`dns_timeout`: another app has it, and DNS did not say whether that is still so. Try again in a moment.' },
  },
  'GET /v1/apps/{id}/domains': { '200': { type: 'array', items: ref('AppCustomDomain'), description: 'The oldest first.' }, '404': noSuch('app') },
  'POST /v1/apps/{id}/domains/{did}/verify': {
    '200': { ...ref('AppCustomDomain'), description: 'Its DNS is right: it serves.' },
    '400': { ...ref('ApiError'), description: '`invalid_hostname`: it became a name that no app can have.' },
    '404': noSuch('app or domain'),
    '409': { ...ref('ApiError'), description: '`domain_taken`: another app has it, and its DNS still says so.' },
    '422': { ...DNS_REFUSAL, description: 'Its DNS is wrong: `txt_missing` or `dns_not_pointed`. A domain that serves goes on for some days all the same.' },
    '503': { oneOf: [DNS_REFUSAL, ref('ApiError')], description: '`dns_timeout`: DNS did not answer, and nothing was decided. Try again in a moment.' },
  },
  'PATCH /v1/apps/{id}/domains/{did}': {
    '200': ref('AppCustomDomain'),
    '400': { ...ref('ApiError'), description: '`invalid_redirect`: `redirect_to` is no hostname that an app can have.' },
    '404': noSuch('app or domain'),
    '409': { ...ref('ApiError'), description: '`redirect_not_serving`: the other one is not of this app, or not verified. `redirect_loop`: it is the same one. `redirect_chain`: one of the two redirects, or is redirected to, already.' },
  },
  'DELETE /v1/apps/{id}/domains/{did}': {
    '200': { type: 'object', description: 'It serves the app no more.', properties: { id: { type: 'string' }, deleted: { type: 'boolean', enum: [true] } }, required: ['id', 'deleted'] },
    '404': noSuch('app or domain'),
  },
  'GET /v1/apps/projects': { '200': { type: 'array', maxItems: 50, items: ref('AppProject'), description: 'By name.' } },
  'POST /v1/apps/projects': {
    '201': ref('AppProject'), '400': ref('ApiError'), '409': { ...ref('ApiError'), description: '`project_name_taken`, in any case of its letters.' },
    '429': { ...ref('ApiError'), description: '`project_limit_exceeded`: an organization can have 50.' },
  },
  'GET /v1/apps/projects/{id}': { '200': ref('AppProject'), '404': NO_PROJECT },
  'PATCH /v1/apps/projects/{id}': { '200': ref('AppProject'), '400': ref('ApiError'), '404': NO_PROJECT, '409': { ...ref('ApiError'), description: '`project_name_taken`' } },
  'DELETE /v1/apps/projects/{id}': {
    '200': { type: 'object', properties: { id: { type: 'string' }, deleted: { type: 'boolean', enum: [true] } }, required: ['id', 'deleted'] },
    '404': NO_PROJECT, '409': { ...ref('ApiError'), description: '`project_has_apps`: `apps` names them.' },
  },
  'GET /v1/apps/templates': { '200': { type: 'object', properties: { templates: { type: 'array', items: ref('AppTemplate') } }, required: ['templates'] } },
  'POST /v1/apps/templates/{id}/deploy': {
    '201': MADE_FROM_TEMPLATE,
    '400': { ...ref('ApiError'), description: '`template_needs_env`: `missing` says which variables. `template_env_unknown`: the template does not ask for those in `unknown`. The others are as for a new app.' },
    '403': ref('ApiError'),
    '404': { ...ref('ApiError'), description: '`template_not_found`' },
    '409': { ...ref('ApiError'), description: '`slug_taken`' },
    '429': { ...ref('ApiError'), description: '`org_app_quota_exceeded`' },
    '502': { ...MADE_FROM_TEMPLATE, description: 'With `wait_for_state=live`: the app is there, and its first release did not go live.' },
  },
  'POST /v1/apps/connections': { '201': ref('GitConnection'), '400': { ...ref('ApiError'), description: '`bad_token`: GitHub does not take it.' } },
  'GET /v1/apps/connections': { '200': { type: 'object', properties: {
    connections: { type: 'array', maxItems: 100, items: ref('GitConnection'), description: 'The newest first.' },
    github_app: { type: 'object', description: 'To connect without a token.', properties: {
      configured: { type: 'boolean', description: 'This API has a GitHub App.' }, slug: { type: 'string' }, install_path: { type: 'string', description: 'The route that says where it is installed.' },
    }, required: ['configured', 'slug', 'install_path'] },
  }, required: ['connections', 'github_app'] } },
  'DELETE /v1/apps/connections/{cid}': {
    '200': { type: 'object', description: 'An app that is built through it keeps serving, and cannot be built again until its source says otherwise.', properties: { id: { type: 'string' }, deleted: { type: 'boolean', enum: [true] } }, required: ['id', 'deleted'] },
    '404': noSuch('connection'),
  },
  'GET /v1/apps/connections/{cid}/repos': {
    '200': { type: 'object', properties: {
      repos: { type: 'array', description: 'A page of those that it can read.', items: { type: 'object', properties: {
        full_name: { type: 'string', description: 'owner/name' }, private: { type: 'boolean' }, default_branch: { type: 'string' }, clone_url: { type: 'string', description: 'The `repo` of an app\'s source.' },
      }, required: ['full_name', 'private', 'default_branch', 'clone_url'] } },
      next_cursor: { type: ['string', 'null'], description: 'Ask with it for the next page; null when there is none. A page can be empty and not be the last.' },
    }, required: ['repos', 'next_cursor'] },
    '404': noSuch('connection'),
    '502': { ...ref('ApiError'), description: '`github_error`: GitHub did not list them.' },
  },
  'GET /v1/apps/github/install': {
    '200': { type: 'object', properties: { url: { type: 'string', description: 'Where the GitHub App is installed. Open it within 15 minutes, in a browser where you are signed in here: the connection is there once you come back.' } }, required: ['url'] },
    '400': { ...ref('ApiError'), description: '`github_app_unconfigured`: this API has no GitHub App. `user_required`: only a person who is signed in can do it.' },
  },
  'POST /v1/apps/static/presign': {
    '200': { type: 'object', properties: {
      key: { type: 'string', description: 'The `bundle_s3_key` of an app\'s source. It is of use for most of a day.' }, upload_url: { type: 'string', description: 'PUT a .tar.gz of the folder here.' }, expires_in_s: { type: 'integer', description: 'How long the address takes it.' },
    }, required: ['key', 'upload_url', 'expires_in_s'] },
    '413': { ...ref('ApiError'), description: '`upload_too_large`' },
    '429': { ...ref('ApiError'), description: '`rate_limited`: wait for the seconds in `retry-after`.' },
    '503': { ...ref('ApiError'), description: '`unavailable`: this API has no object storage.' },
  },
  'GET /v1/apps/log-targets': { '200': { type: 'object', properties: {
    log_targets: { type: 'array', items: ref('AppLogTarget') }, limit: { type: 'integer', description: 'How many an organization can have.' },
  }, required: ['log_targets', 'limit'] }, '404': LOG_TARGETS_OFF },
  'POST /v1/apps/log-targets': { '201': ref('AppLogTarget'), '400': { ...ref('ApiError'), description: '`bad_url` says what the address must be.' } as JSON, '404': LOG_TARGETS_OFF, '409': { ...ref('ApiError'), description: '`log_target_limit`: the organization has as many as it can have.' } as JSON },
  'PATCH /v1/apps/log-targets/{id}': { '200': ref('AppLogTarget'), '400': { ...ref('ApiError'), description: '`bad_url`, or `headers_required`: a new `url` needs the headers again.' } as JSON, '404': LOG_TARGETS_OFF },
  'DELETE /v1/apps/log-targets/{id}': { '200': { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] }, '404': LOG_TARGETS_OFF },
  'POST /v1/apps/log-targets/{id}/test': { '200': { type: 'object', properties: {
    ok: { type: 'boolean', description: 'The target answered 2xx.' }, http_status: { type: ['integer', 'null'] },
    error: { type: ['string', 'null'], description: 'Why there was no answer, in the words of `error` of a log target.' },
  }, required: ['ok', 'http_status', 'error'] }, '404': LOG_TARGETS_OFF, '429': { ...ref('ApiError'), description: '`rate_limited`: wait as long as Retry-After says.' } as JSON, '503': { ...ref('ApiError'), description: '`telemetry_unavailable`: ask again.' } as JSON },
  'GET /v1/apps/{id}/alerts': { '200': { type: 'object', properties: {
    alerts: { type: 'array', items: ref('AppAlert'), description: 'One of each kind that can be told of this app: a static site has only `deploy_failed`.' },
    events: { type: 'array', items: ref('AppAlertEvent'), description: 'The last 50 that fired, newest first.' },
    channels: { type: 'object', description: 'What can be sent to now: false when mail is not set up, or no webhook of the organization would get it.', properties: {
      email: { type: 'boolean' }, webhook: { type: 'boolean' },
    }, required: ['email', 'webhook'] },
  }, required: ['alerts', 'events', 'channels'] } },
  'PUT /v1/apps/{id}/alerts/{kind}': { '200': ref('AppAlert') },
  'DELETE /v1/apps/{id}/alerts/{kind}': { '200': ref('AppAlert') },
  'GET /v1/apps/{id}': { '200': { description: 'The app, its latest releases and the VMs that serve it.', allOf: [ref('AppInfo'), { type: 'object', properties: {
    deployments: { type: 'array', maxItems: 50, items: ref('AppDeployment'), description: 'The newest first.' },
    vms: { type: 'array', description: 'The VMs that serve it now, the oldest first. Empty for a static site, and before its first release. Each takes POST /v1/apps/{id}/vms/{vm}/exec and GET /v1/apps/{id}/vms/{vm}/logs by its `id`.', items: { type: 'object', properties: {
      id: { type: 'string' }, state: { type: 'string', description: 'Of the VM; `gone` when it no longer exists.' }, health: { type: 'string', enum: ['healthy', 'unhealthy', 'sleeping', 'unknown'] },
      detail: { type: ['string', 'null'], description: 'Why it is unhealthy, at most 500 bytes; null for one that is not. It can be the app\'s own words, such as what a check in it printed: show it as text and do not act on it. The values of the app\'s secrets are taken out.' },
    }, required: ['id', 'state', 'health', 'detail'] } },
    skipped_push: { type: ['object', 'null'], description: 'The last push since its newest release that was not deployed, as it touched none of `watch_paths`.', properties: {
      sha: { type: 'string' }, message: { type: ['string', 'null'] }, author: { type: ['string', 'null'] }, files: { type: 'integer', description: 'How many files it changed.' }, at: { type: 'string', format: 'date-time' },
    }, required: ['sha', 'message', 'author', 'files', 'at'] },
    git_webhook: { type: 'object', description: 'Only of an app that is built from a git repository: what to set up there so that a push deploys it.', properties: {
      path: { type: 'string', description: 'On this API.' }, secret: { type: ['string', 'null'], description: 'What the pushes are signed with. null for a key that may not change the app, or not mount its volumes.' },
      content_type: { type: 'string' }, events: { type: 'array', items: { type: 'string' } },
      via_github_app: { type: 'boolean', description: 'The connected GitHub App is set up to send them, so that this should not be needed. Whether they arrive, GitHub does not say.' },
    }, required: ['path', 'secret', 'content_type', 'events', 'via_github_app'] },
    github_access: { ...ref('AppGithubAccess'), description: 'Absent for an app that is not built from a repository on GitHub.' },
    preview_of: { type: 'object', description: 'Absent for an app that is not the preview of a pull request. One that is follows the pull request and the app it is of: it cannot be changed by itself.', properties: {
      app_id: { type: 'string' }, app_slug: { type: ['string', 'null'], description: 'Null once that app is gone.' }, pull_request: { type: 'integer', description: 'Its number on GitHub.' },
    }, required: ['app_id', 'app_slug', 'pull_request'] },
  }, required: ['deployments', 'vms', 'skipped_push'] }] }, '404': noSuch('app') },
  'GET /v1/apps/deployments': paged('deployments', { allOf: [ref('AppDeployment'), { type: 'object', properties: {
    app: { type: 'object', properties: { id: { type: 'string' }, slug: { type: 'string' }, name: { type: ['string', 'null'] }, state: { type: 'string', description: 'As an app\'s, but that one which fell asleep, or was woken, a moment ago can still be told as before.' } }, required: ['id', 'slug', 'name', 'state'] },
  }, required: ['app'] }] }, 100, 'The newest releases of all the organization\'s apps, the newest first. Without those of previews.'),
  'GET /v1/apps/{id}/deployments': { '200': { type: 'array', maxItems: 200, items: ref('AppDeployment'), description: 'The newest first.' }, '404': noSuch('app') },
  'GET /v1/apps/{id}/deployments/{d}': {
    '200': { allOf: [ref('AppDeployment'), { type: 'object', properties: { build_logs: { type: 'string', description: 'All of its log so far.' } }, required: ['build_logs'] }] },
    '404': noSuch('release'),
  },
  'GET /v1/apps/{id}/deployments/{d}/logs': {
    '200': { type: 'object', description: 'What its build printed, and after a failed health check what the app did.', properties: {
      text: { type: 'string', description: 'What came after `cursor`.' }, cursor: { type: 'integer', description: 'Ask with it for what comes next.' }, done: { type: 'boolean', description: 'Nothing more will come.' },
    }, required: ['text', 'cursor', 'done'] },
    '404': noSuch('release'),
  },
  'POST /v1/apps/{id}/deployments/{d}/cancel': {
    '202': { type: 'object', properties: {
      deployment: { type: 'object', properties: { id: { type: 'string' }, seq: { type: 'integer' }, status: { type: 'string', enum: ['cancelled'] } }, required: ['id', 'seq', 'status'] },
      release_cmd_may_have_run: { type: 'boolean', enum: [true], description: 'Its release command had been sent, and may have run.' },
    }, required: ['deployment'] },
    '404': noSuch('release'),
    '409': { ...ref('ApiError'), description: '`not_cancellable`: visitors are being sent to it already, or it is over. Its `status` says which.' },
  },
  'POST /v1/apps/{id}/deploy': {
    '200': { ...ref('AppDeploymentEnd'), description: 'With `wait_for_state=live`: it is live.' },
    '202': APP_QUEUED,
    '400': { ...ref('ApiError'), description: 'Among others: `bad_source`, `repo_not_found`, `ref_not_found`, `port_refused`.' },
    '403': ref('ApiError'),
    '404': noSuch('app'),
    '409': { ...ref('ApiError'), description: '`no_source`: the app has nothing to deploy yet. `app_is_preview`: it follows its pull request. `app_stopped`: it was stopped meanwhile. `source_changed`: its source was, again and again. `upload_expired`: upload it again.' },
    '502': { oneOf: [ref('AppDeploymentEnd'), ref('ApiError')], description: 'With `wait_for_state=live`: it did not go live. Or `git_unreachable`: then nothing was queued.' },
  },
  'POST /v1/apps/{id}/rollback': {
    '200': { ...ref('AppDeploymentEnd'), description: 'With `wait_for_state=live`: it is live.' },
    '202': APP_QUEUED,
    '403': ref('ApiError'),
    '404': noSuch('app'),
    '409': { ...ref('ApiError'), description: '`no_rollback_target`: there is no such release, it never served, or what it is made of is no longer kept. `already_live`: it is the one that serves. `restore_refused`: it has a release command, and would have to be built again. `app_is_preview`, `app_stopped`: as for a deploy.' },
    '502': { ...ref('AppDeploymentEnd'), description: 'With `wait_for_state=live`: it did not go live.' },
  },
  'POST /v1/apps/{id}/deploy-hook': { '201': { type: 'object', description: 'The hook, and the end of the one before it.', properties: {
    path: { type: 'string', description: 'Its secret address on this API, shown this once. One POST to it, with no body, deploys the app as it is. What follows `?key=` is its key: a tool that can send a header sends it as `Authorization: Bearer` instead, as a proxy on the way can log an address.' }, created_at: { type: 'string', format: 'date-time' },
  }, required: ['path', 'created_at'] }, '404': ref('ApiError') },
  'DELETE /v1/apps/{id}/deploy-hook': { '200': { type: 'object', description: 'The app has no deploy hook now. The same when it had none.', properties: { deploy_hook: { type: 'null' } }, required: ['deploy_hook'] }, '404': ref('ApiError') },
  'POST /v1/apps/{id}/deploy-hook/run': { '202': { type: 'object', properties: { queued: { type: 'boolean' }, deployment: { type: 'object', additionalProperties: true } }, required: ['queued', 'deployment'] },
    '402': ref('ApiError'), '404': { ...ref('ApiError'), description: 'There is no such app, it has no deploy hook, or the key is not its key.' } as JSON, '409': { ...ref('ApiError'), description: '`app_stopped`, `rolled_back`, `volumes_changed` or `no_source`: the app is not deployed by its hook as it is now.' } as JSON, '429': ref('ApiError') },
  'POST /v1/apps/{id}/git-push': { '200': { type: 'object', description: 'The push was taken. `deploying`: a release was queued for it. `ignored`: why none was.', properties: {
    ok: { type: 'boolean' }, deploying: { type: 'boolean' }, ignored: { type: 'string' }, branch: { type: 'string' }, deployment: { type: 'object', additionalProperties: true }, pong: { type: 'boolean', description: 'The answer to a ping.' },
  }, required: ['ok'] }, '400': { ...ref('ApiError'), description: '`repo_not_found` or `ref_not_found`: the repository cannot be read any more, or has no such branch.' } as JSON,
    '401': { ...ref('ApiError'), description: 'The signature is not one with the secret of `git_webhook`.' } as JSON, '402': ref('ApiError'), '404': ref('ApiError'),
    '409': { ...ref('ApiError'), description: '`volumes_changed`: the app has other volumes now, and `git_webhook` another secret.' } as JSON, '413': ref('ApiError'),
    '502': { ...ref('ApiError'), description: '`git_unreachable` or `push_not_found`: the repository did not say what the branch holds. Nothing was deployed. Send the push again.' } as JSON },
  'GET /v1/apps/{id}/previews': { '200': ref('AppPreviews'), '404': ref('ApiError'), '409': { ...ref('ApiError'), description: '`region_unsupported`: there are no previews in this region yet.' } as JSON },
  'POST /v1/apps/{id}/previews/{number}/deploy': {
    '202': { ...ref('AppPullRequest'), description: 'It is in line, and is deployed as soon as there is room. It counts as a message of the pull request: an app of the same repository whose previews were turned on after the last one begins with it too.' } as JSON,
    '404': { ...ref('ApiError'), description: '`pull_request_not_found`: the GitHub App has no access to the repository, or there is no pull request of this number.' } as JSON,
    '409': { ...ref('ApiError'), description: '`region_unsupported`: there are no previews in this region yet. `no_preview`: it can have none, and `reason` says why: `off`, `moved`, `disconnected`, `closed`, `fork`, `other_base`, or `rows` when there are too many pull requests.' } as JSON,
    '502': { ...ref('ApiError'), description: '`git_unreachable`: GitHub did not say, just now.' } as JSON,
  },
  'GET /v1/apps/{id}/logs/search': { '200': { oneOf: [{ type: 'object', description: 'What the app printed, over all its VMs, those that are gone included. Newest first. A line that was read and stored again within 24 hours is one line, at the time it was first read; one stored again later than that can show, and count, twice, with the same `id`.', properties: {
    lines: { type: 'array', items: APP_LOG_LINE },
    older: { type: ['string', 'null'], description: 'Send it back as `cursor`, with the same filters, for the lines before these. An answer can hold few lines, or none, and still have one: `searched_to` says how far back it looked. Null: that is all.' },
    searched_to: { type: 'string', format: 'date-time' },
    tail: { type: ['string', 'null'], description: 'Send it back as `tail`, with the same filters, for what comes in from now on. Null with `until` or `cursor`.' },
    kept_since: { type: 'string', format: 'date-time', description: 'Nothing from before this is kept.' },
    capped: { type: 'array', description: 'When lines were left out of the time asked for, because the app or its organization had used up its day, the oldest first. Between two of these all is there. The last `until` is ahead of now while that goes on. Empty on the pages after the first.', items: { type: 'object', properties: {
      since: { type: 'string', format: 'date-time' }, until: { type: 'string', format: 'date-time' }, bytes: { type: 'integer', description: 'Bytes of log text left out.' },
    }, required: ['since', 'until', 'bytes'] } },
  }, required: ['lines', 'older', 'searched_to', 'tail', 'kept_since', 'capped'] }, { type: 'object', description: 'With `tail`: what came in since, oldest first, in the order it arrived. A line can come late, after newer ones.', properties: {
    lines: { type: 'array', items: APP_LOG_LINE, description: 'One can come twice; its `id` is then the same.' },
    tail: { type: 'string', description: 'For the next time. Ask every two seconds or so.' },
    more: { type: 'boolean', description: 'There are others already: ask again at once.' },
    skipped: { type: 'boolean', description: 'It was so far behind that lines before these were left out, or can have been: more than 30 s with more to come than fits, or more than 15 minutes. The search has them.' },
  }, required: ['lines', 'tail', 'more', 'skipped'] }] }, ...OBSERVE_REFUSALS },
  'GET /v1/apps/{id}/logs/summary': { '200': { type: 'object', description: 'How many lines the search finds with the same filters, each in the bucket of its time.', properties: {
    step_s: { type: 'integer', description: 'Seconds a bucket lasts.' },
    not_counted: { type: ['string', 'null'], description: 'Why nothing is counted, to be shown as it is: for an app that has secrets a search by text (`q`) is not, whatever the text. The other filters are. Null: it is counted.' },
    buckets: { type: 'array', description: 'At most 48, the oldest first, empty ones too. None when nothing is counted.', items: { type: 'object', properties: {
      t: { type: 'string', format: 'date-time', description: 'Its start.' }, info: { type: 'integer' }, warn: { type: 'integer' }, error: { type: 'integer' },
    }, required: ['t', 'info', 'warn', 'error'] } },
    total: { type: ['integer', 'null'], description: 'Null when nothing is counted.' },
    missing: TELEMETRY_MISSING, uncertain_before: TELEMETRY_UNCERTAIN,
    vms: { type: 'array', description: 'At most 50 VMs with such lines, whichever `vm` was asked for, the last to print first. When nothing is counted, whatever the text too.', items: { type: 'object', properties: {
      id: { type: 'string' }, release: { type: ['integer', 'null'], description: 'The number of the release it ran.' }, last_at: { type: 'string', format: 'date-time' },
    }, required: ['id', 'release', 'last_at'] } },
  }, required: ['step_s', 'not_counted', 'buckets', 'total', 'missing', 'uncertain_before', 'vms'] }, ...OBSERVE_REFUSALS },
  'GET /v1/apps/{id}/requests': { '200': { type: 'object', description: 'Visits to the app by steps of time, as they were counted on their way to it. Not counted: health probes, visitors its access rule turned away, and what was refused for overload.', properties: {
    from: { type: 'string', format: 'date-time' }, to: { type: 'string', format: 'date-time' }, step_s: { type: 'integer', description: 'Seconds a step lasts.' },
    points: { type: 'array', description: 'Every step, the oldest first, those without a visit too. The last one is still going on.', items: { type: 'object', properties: {
      t: { type: 'string', format: 'date-time', description: 'Its start.' }, requests: { type: 'integer' }, s2: { type: 'integer', description: 'Answered 2xx.' }, s3: { type: 'integer' },
      s4: { type: 'integer', description: 'Answered 4xx, and visitors who left before an answer.' }, s5: { type: 'integer', description: 'Answered 5xx by the app.' },
      no_answer: { type: 'integer', description: 'The app\'s VM did not answer, and the platform answered 502, 503 or 504 for it.' },
      wakes: { type: 'integer', description: 'Of `requests`, those that found the app asleep. In no latency.' },
      p50_ms: { type: ['number', 'null'], description: 'Time to the first byte, within 9.1 %. Null: nothing was measured.' }, p95_ms: { type: ['number', 'null'] }, p99_ms: { type: ['number', 'null'] },
      bytes_in: { type: 'integer', description: 'Sent by visitors, over WebSockets too.' }, bytes_out: { type: 'integer', description: 'Sent to visitors, over WebSockets too.' },
    }, required: ['t', 'requests', 's2', 's3', 's4', 's5', 'no_answer', 'wakes', 'p50_ms', 'p95_ms', 'p99_ms', 'bytes_in', 'bytes_out'] } },
    total: { type: 'object', properties: { requests: { type: 'integer' }, errors: { type: 'integer', description: '`s5` and `no_answer` together.' }, p95_ms: { type: ['number', 'null'] } }, required: ['requests', 'errors', 'p95_ms'] },
    releases: { type: 'array', description: 'Releases that went live in this time, the oldest first.', items: { type: 'object', properties: { number: { type: 'integer' }, id: { type: 'string' }, at: { type: 'string', format: 'date-time' } }, required: ['number', 'id', 'at'] } },
    missing: TELEMETRY_MISSING, uncertain_before: TELEMETRY_UNCERTAIN,
    capped: { type: 'array', description: 'Requests of the whole app that were served and not counted, for want of room: each time without a gap for itself, the oldest first, and at most 100 as in `missing`. The last `until` is ahead of now while that goes on.', items: { type: 'object', properties: {
      since: { type: 'string', format: 'date-time' }, until: { type: 'string', format: 'date-time' }, requests: { type: 'integer' },
    }, required: ['since', 'until', 'requests'] } },
  }, required: ['from', 'to', 'step_s', 'points', 'total', 'releases', 'missing', 'uncertain_before', 'capped'] }, ...OBSERVE_REFUSALS },
  'POST /v1/apps/{id}/exec': { '200': { type: 'object', properties: {
    exit_code: { type: 'integer', description: '-1 when it has none.' }, stdout: { type: 'string' }, stderr: { type: 'string' }, duration_ms: { type: 'integer' },
    truncated: { type: 'boolean' }, timed_out: { type: 'boolean' }, error: { type: 'string' },
    vm: { type: 'string', description: 'The VM this is of.' }, other_vms: { type: 'integer', description: 'How many more VMs serve the app.' },
  }, required: ['exit_code', 'stdout', 'stderr', 'duration_ms', 'truncated', 'vm', 'other_vms'] } },
  'GET /v1/apps/{id}/logs': { '200': { type: 'object', description: 'The end of what the app itself printed, of one VM: its lines carry no time to put several in order by.', properties: {
    logs: { type: 'string' }, truncated: { type: 'boolean', description: 'The app printed more than this: earlier lines, or part of the first.' }, exit_code: { type: 'integer' },
    vm: { type: 'string', description: 'The VM this is of.' }, other_vms: { type: 'integer', description: 'How many more VMs serve the app.' },
  }, required: ['logs', 'truncated', 'vm', 'other_vms'] } },
  'POST /v1/apps/{id}/vms/{vm}/exec': { '200': { type: 'object', properties: {
    exit_code: { type: 'integer', description: '-1 when it has none.' }, stdout: { type: 'string' }, stderr: { type: 'string' }, duration_ms: { type: 'integer' },
    truncated: { type: 'boolean' }, timed_out: { type: 'boolean' }, error: { type: 'string' },
    vm: { type: 'string', description: 'The VM this is of.' }, other_vms: { type: 'integer', description: 'How many more VMs serve the app.' },
  }, required: ['exit_code', 'stdout', 'stderr', 'duration_ms', 'truncated', 'vm', 'other_vms'] } },
  'GET /v1/apps/{id}/vms/{vm}/logs': { '200': { type: 'object', description: 'The end of what the app itself printed, of one VM: its lines carry no time to put several in order by.', properties: {
    logs: { type: 'string' }, truncated: { type: 'boolean', description: 'The app printed more than this: earlier lines, or part of the first.' }, exit_code: { type: 'integer' },
    vm: { type: 'string', description: 'The VM this is of.' }, other_vms: { type: 'integer', description: 'How many more VMs serve the app.' },
  }, required: ['logs', 'truncated', 'vm', 'other_vms'] } },
  'GET /v1/apps/{id}/telemetry': { '200': { type: 'object', properties: {
    day: { type: 'object', description: 'The UTC day that `stored`, `left_out` and the limits are of.', properties: { since: { type: 'string', format: 'date-time' }, until: { type: 'string', format: 'date-time' } }, required: ['since', 'until'] },
    signals: { type: 'array', items: { type: 'object', properties: {
      signal: { type: 'string', enum: ['logs', 'requests', 'samples'], description: '`samples`: CPU, memory and disk of the VMs.' },
      kept_days: { type: 'integer' }, kept_since: { type: 'string', format: 'date-time' },
      stored: { type: 'object', properties: { app: TELEMETRY_AMOUNT, org: TELEMETRY_AMOUNT }, required: ['app', 'org'] },
      limit: { type: 'object', description: 'What one day may hold: of one app, and of all apps of the organization in this region.', properties: { app: TELEMETRY_AMOUNT, org: TELEMETRY_AMOUNT }, required: ['app', 'org'] },
      left_out: { type: 'array', description: 'What was not stored, the most bytes first.', items: { type: 'object', properties: {
        reason: { type: 'string', description: '`app_day`, `org_day`: over a limit of the day. Any other: there was no room for it at that moment.' },
        since: { type: 'string', format: 'date-time' }, until: { type: 'string', format: 'date-time' },
        rows: { type: 'integer', description: '0 for text that was passed over unread.' }, bytes: { type: 'integer' },
      }, required: ['reason', 'since', 'until', 'rows', 'bytes'] } },
      resumes_at: { type: ['string', 'null'], format: 'date-time', description: 'Over a limit of the day: until then only part is stored, or nothing.' },
    }, required: ['signal', 'kept_days', 'kept_since', 'stored', 'limit', 'left_out', 'resumes_at'] } },
  }, required: ['day', 'signals'] }, ...OBSERVE_REFUSALS },
  'GET /v1/apps/{id}/metrics': { '200': { type: 'object', description: 'CPU is the average over the app\'s VMs, memory is the sum of theirs, and disk is that of the fullest: do not read one as the other.', properties: {
    points: { type: 'array', description: 'The oldest first. A time nothing was measured in, as while the app was asleep, has none.', items: { type: 'object', properties: {
      t: { type: 'integer', description: 'Epoch seconds. Past 24 h, and of one VM, the start of its step; CPU and memory are then averages over it.' },
      cpu_pct: { type: ['number', 'null'], description: 'Percent of a VM\'s CPU, averaged over the VMs that ran.' },
      mem_mb: { type: ['number', 'null'], description: 'Memory in use as their hosts see it, file cache included, added up over the VMs that ran.' },
      vms: { type: 'integer', description: 'How many VMs the memory is of; absent on points from before this was kept.' },
      mem_limit_mb: { type: ['number', 'null'], description: 'What those VMs could hold together. Read this point\'s mem_mb against it; absent on points from before this was kept.' },
      mem_own_mb: { type: 'integer', description: 'What the programs in those VMs hold, as the VMs\' own kernels count it: file cache is not in it. Absent when one of them did not report it, past 24 h, and of one VM.' },
      mem_own_limit_mb: { type: 'integer', description: 'What those VMs have by the same count. Read this point\'s mem_own_mb against it.' },
      disk_used_mb: { type: ['integer', 'null'], description: 'Of the VM whose disk was fullest in this step. Null: nobody said so in this step, or `disk_unavailable`.' },
      disk_limit_mb: { type: ['integer', 'null'], description: 'The size of that disk.' },
    }, required: ['t', 'cpu_pct', 'mem_mb', 'disk_used_mb', 'disk_limit_mb'] } },
    step_s: { type: 'integer', description: 'Seconds between two points, while the app runs.' },
    disk_unavailable: { type: 'boolean', description: 'How full the disks are could not be read just now: ask again. CPU and memory are as they were. False where no telemetry is kept, which never knows it.' },
    mem_limit_mb: { type: ['number', 'null'], description: 'What the VMs that run now can hold together.' },
    vms: { type: 'integer', description: 'How many VMs run now.' },
  }, required: ['points', 'step_s', 'disk_unavailable', 'mem_limit_mb', 'vms'] },
    '400': { ...ref('ApiError'), description: 'A parameter is wrong. An installation that keeps no telemetry has only 1h and 24h, and no `vm`.' } as JSON,
    '429': { ...ref('ApiError'), description: '`rate_limited`: wait as long as Retry-After says. Not for 1h and 24h without `vm`.' } as JSON,
    '503': { ...ref('ApiError'), description: '`telemetry_unavailable`: not available right now, ask again. Not for 1h and 24h without `vm`.' } as JSON,
  },
  'GET /v1/apps/{id}/traces': { '200': { type: 'object', description: 'The requests the app served, as its own OpenTelemetry SDK told of them.', properties: {
    traces: { type: 'array', items: APP_TRACE },
    older: { type: ['string', 'null'], description: 'Send it back as `cursor`, with the same filters, for those that come after these. Null: that is all.' },
    kept_since: { type: 'string', format: 'date-time', description: 'Nothing from before this is kept.' },
    capped: { type: 'array', description: 'When spans of the time asked for were left out: one for each day that the app or its organization had used up, to the end of that day. The last `until` is ahead of now while that goes on. Empty on the pages after the first.', items: { type: 'object', properties: {
      since: { type: 'string', format: 'date-time' }, until: { type: 'string', format: 'date-time' },
    }, required: ['since', 'until'] } },
    sampled: { type: 'array', description: 'When only some traces were kept, because the app sent more than a day holds: one in `one_of`, whole, so that there are some from all of the day. The oldest first; times close together are one. Between two of these every trace is there. It is no error, and the app was not told of one. Empty on the pages after the first.', items: { type: 'object', properties: {
      since: { type: 'string', format: 'date-time' }, until: { type: 'string', format: 'date-time' }, one_of: { type: 'integer', minimum: 2, description: 'One trace in so many was kept, on average over the spans of that time.' },
    }, required: ['since', 'until', 'one_of'] } },
    routes: { type: 'array', items: { type: 'string' }, description: 'The 100 routes with the most requests in the time asked for, for `route`. Empty on the pages after the first.' },
    sends: { type: 'boolean', description: 'Whether what the app runs now was told where to send its traces. False: it cannot send any here yet.' },
  }, required: ['traces', 'older', 'kept_since', 'capped', 'sampled', 'routes', 'sends'] }, ...OBSERVE_REFUSALS },
  'GET /v1/apps/{id}/traces/{trace}': { '200': { type: 'object', description: 'Every span of one trace that this app sent, in the order they began.', properties: {
    id: { type: 'string' },
    partial: { type: 'boolean', description: 'Said of all the trace, also where not all of it is in the answer: steps of it came and no request of it did. That is not over, or its VM ended first.' },
    incomplete: { type: 'boolean', description: 'Spans of the app were left out while this trace came in, as `sampled` or `capped` of the list says, and some can have been its own.' },
    truncated: { type: 'boolean', description: 'There is more than one answer holds. The spans from `span` on are here first, or without it the first of the trace.' },
    spans: { type: 'array', items: APP_SPAN },
  }, required: ['id', 'partial', 'incomplete', 'truncated', 'spans'] }, ...OBSERVE_REFUSALS },
  'POST /v1/sandboxes/{id}/exec': { '200': ref('ExecResponse') },
  'POST /v1/sandboxes/{id}/run-code': { '200': ref('RunCodeResult') },
  'POST /v1/sandboxes/{id}/processes': {
    '201': {
      type: 'object',
      properties: {
        handle: { type: 'string' }, pid: { type: 'integer' }, pty: { type: 'boolean' },
      },
      required: ['handle', 'pid'],
    },
  },
  'POST /v1/sandboxes/{id}/keys': { '201': ref('SandboxKeyMinted') },
  'GET /v1/sandboxes/{id}/keys': {
    '200': {
      type: 'object',
      properties: { keys: { type: 'array', items: ref('SandboxKey') } },
      required: ['keys'],
    },
  },
  'DELETE /v1/sandboxes/{id}/keys/{keyId}': {
    '200': {
      type: 'object',
      description: 'The key and every key minted from it are revoked.',
      properties: { id: { type: 'string' }, revoked: { type: 'boolean' } },
      required: ['id', 'revoked'],
    },
  },
  'POST /v1/sandboxes/{id}/schedules': { '201': ref('SandboxSchedule') },
  'GET /v1/sandboxes/{id}/schedules': {
    '200': {
      type: 'object',
      properties: { schedules: { type: 'array', items: ref('SandboxSchedule') } },
      required: ['schedules'],
    },
  },
  'DELETE /v1/sandboxes/{id}/schedules/{scheduleId}': {
    '200': {
      type: 'object',
      description: 'The schedule runs no more. A run already in progress keeps running.',
      properties: { id: { type: 'string' }, deleted: { type: 'boolean' } },
      required: ['id', 'deleted'],
    },
  },
  'GET /v1/sandboxes/{id}/processes': {
    '200': {
      type: 'object',
      properties: { procs: { type: 'array', items: ref('ManagedProc') } },
      required: ['procs'],
    },
  },
  // The record, plus `wait_timed_out` when ?wait_ms= was used. Deliberately NOT
  // folded into the record's own `timed_out`: that one means the process was
  // killed at its deadline, this one means the WAIT gave up and the process is
  // still running. A client that conflates them reports a healthy long build as
  // killed.
  'GET /v1/sandboxes/{id}/processes/{handle}': {
    '200': {
      allOf: [
        ref('ManagedProc'),
        { type: 'object', properties: { wait_timed_out: { type: 'boolean', description: 'Only with ?wait_ms=. The WAIT elapsed; the process is still running.' } } },
      ],
    },
  },
  'GET /v1/sandboxes/{id}/processes/{handle}/logs': { '200': ref('ProcLogs') },
  'GET /v1/sandboxes/{id}/logs': { '200': ref('SandboxLogs') },
  'GET /v1/sandboxes/{id}/network/blocked': { '200': ref('BlockedConnections'), '404': ref('ApiError'), '502': ref('ApiError'), '504': ref('ApiError') },
  'GET /v1/sandboxes/{id}/events': { '200': ref('SandboxEvents'), '404': ref('ApiError') },
  'POST /v1/sandboxes/{id}/processes/{handle}/stdin': {
    '200': {
      type: 'object',
      properties: { written: { type: 'integer' }, closed: { type: 'boolean' } },
      required: ['written'],
    },
  },
  'POST /v1/sandboxes/{id}/processes/{handle}/signal': {
    '200': {
      type: 'object',
      properties: { ok: { type: 'boolean' }, signal: { type: 'integer', description: 'The resolved numeric signal, even when a name was sent.' } },
      required: ['ok'],
    },
  },
  'POST /v1/sandboxes/{id}/processes/{handle}/resize': {
    '200': {
      type: 'object',
      properties: { ok: { type: 'boolean' }, cols: { type: 'integer' }, rows: { type: 'integer' } },
      required: ['ok'],
    },
  },
  // Idempotent: the record is retained, not deleted, so a second kill is still
  // 200 and the final logs stay readable through the retention window.
  'DELETE /v1/sandboxes/{id}/processes/{handle}': {
    '200': {
      type: 'object',
      properties: { ok: { type: 'boolean' }, handle: { type: 'string' } },
      required: ['ok', 'handle'],
    },
  },
  'POST /v1/sandboxes/{id}/expose': { '200': ref('ExposedPort') },
  'DELETE /v1/sandboxes/{id}': {
    '200': {
      type: 'object',
      properties: { id: { type: 'string' }, state: { type: 'string' } },
      required: ['id', 'state'],
    },
  },
  'POST /v1/sandboxes/{id}/resume': {
    '200': {
      type: 'object',
      properties: {
        id: { type: 'string' }, state: { type: 'string' },
        host_id: { type: ['string', 'null'] },
      },
      required: ['id', 'state'],
    },
  },
  'GET /v1/sandboxes/{id}/files/find': {
    '200': {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        matches: { type: 'array', items: { type: 'string' } },
        error: { type: 'string' },
      },
      required: ['ok', 'matches'],
    },
  },
  'GET /v1/sandboxes/{id}/files/grep': {
    '200': {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        lines: { type: 'array', items: { type: 'string' } },
        error: { type: 'string' },
      },
      required: ['ok', 'lines'],
    },
  },
  'GET /v1/sandboxes/{id}/files/list': {
    '200': {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        entries: { type: 'array', items: ref('FsEntry') },
        error: { type: 'string' },
      },
      required: ['ok'],
    },
  },
  'POST /v1/secrets': { '201': ref('Secret') },
  'GET /v1/secrets': {
    '200': {
      type: 'object',
      properties: {
        items: { type: 'array', items: ref('Secret') },
        total: { type: 'integer', description: 'Live secrets in the whole org, NOT the page — it does not count down as you page.' },
        cursor: { type: ['string', 'null'], description: 'Pass as ?cursor= for the next page. null on the last page.' },
      },
      required: ['items', 'total', 'cursor'],
    },
  },
  'GET /v1/secrets/{id}': {
    '200': {
      allOf: [ref('Secret'), { type: 'object', properties: { bindings: { type: 'array', items: ref('SecretBinding') } } }],
    },
  },
  'PATCH /v1/secrets/{id}': { '200': ref('Secret') },
  'POST /v1/secrets/{id}/versions': { '200': ref('Secret') },
  'DELETE /v1/secrets/{id}': {
    '200': {
      type: 'object',
      properties: {
        id: { type: 'string' }, name: { type: 'string' },
        deleted: { type: 'boolean' },
        value_erased: { type: 'boolean', description: 'Always true: delete overwrites the stored ciphertext, it does not merely flag the row.' },
      },
      required: ['id', 'deleted', 'value_erased'],
    },
  },
  'GET /v1/sandboxes/{id}/secrets': { '200': ref('SandboxSecrets') },
  'PUT /v1/sandboxes/{id}/secrets': { '200': ref('SandboxSecrets') },
  // The revoke ALWAYS lands when this returns 200. `warning` says the host
  // refused the re-pushed egress policy afterwards, which leaves this sandbox's
  // requests to that hostname failing CLOSED — same contract as the imperative
  // unbind below, and on the schema for the same reason.
  'DELETE /v1/sandboxes/{id}/secrets/{alias}': {
    '200': {
      allOf: [
        ref('SandboxSecrets'),
        {
          type: 'object',
          properties: {
            warning: {
              type: 'string',
              description: 'Present ONLY when the binding was revoked but the host rejected the updated egress policy. '
                + 'Requests from that sandbox to the allowed hostname fail closed until the policy is re-applied '
                + '(POST /v1/sandboxes/{id}/network, or the next start).',
            },
          },
        },
      ],
    },
  },
  'POST /v1/secrets/bindings': { '201': ref('SecretBinding') },
  // The revoke ALWAYS succeeds when this returns 200; `warning` says the host
  // refused the re-pushed egress policy, which leaves the sandbox's requests to
  // the allowed hostname failing CLOSED (503) until it is re-applied. It is on
  // the response schema so generated clients keep it — a client that drops it
  // reports a broken datapath as a clean success.
  'DELETE /v1/secrets/bindings/{id}': {
    '200': {
      allOf: [
        ref('SecretBinding'),
        {
          type: 'object',
          properties: {
            warning: {
              type: 'string',
              description: 'Present ONLY when the binding was revoked but the host rejected the updated egress policy. '
                + 'Requests from that sandbox to the allowed hostname fail closed until the policy is re-applied '
                + '(POST /v1/sandboxes/{id}/network, or the next start).',
            },
          },
        },
      ],
    },
  },
  'GET /v1/templates': { '200': { type: 'array', items: ref('TemplateInfo') } },
  'POST /v1/templates/{id}/prepare': {
    '200': ref('TemplatePreparationReady'),
    '202': ref('TemplatePreparationPending'),
    '400': ref('ApiError'),
    '403': ref('ApiError'),
    '404': ref('ApiError'),
    '409': ref('ApiError'),
    '503': ref('ApiError'),
  },
  'POST /v1/templates/{id}/materialize': {
    '200': ref('TemplateMaterialization'),
    '202': ref('TemplateMaterialization'),
    '404': ref('ApiError'),
    '409': ref('ApiError'),
    '502': ref('TemplateMaterialization'),
    '503': ref('TemplateMaterialization'),
  },
  // ── Volumes v1 ──
  'POST /v1/volumes': { '201': ref('Volume'), '400': ref('ApiError'), '403': ref('ApiError'), '409': ref('ApiError') },
  'GET /v1/volumes': {
    '200': {
      type: 'object',
      properties: {
        volumes: { type: 'array', items: ref('Volume') }, next_cursor: { type: ['string', 'null'] },
        legacy_volumes: { type: 'array', items: ref('LegacyVolume'), description: 'Only with include_legacy=true.' },
        limits: { type: 'object', description: 'Only with include=limits: the organization\'s volume quotas and what it uses of them.' },
      },
      required: ['volumes', 'next_cursor'],
    },
  },
  'GET /v1/volumes/limits': {
    '200': {
      type: 'object',
      properties: {
        max_volumes: { type: ['integer', 'null'], description: 'null = unlimited.' }, max_bytes_per_volume: { type: 'integer' }, commits_per_minute: { type: 'integer' },
        max_stored_bytes: { type: ['integer', 'null'], description: 'Organization budget for stored volume bytes, history and pending uploads included. null = unlimited.' },
        max_mounts_per_sandbox: { type: 'integer', description: 'Disk mounts per sandbox, each a disk in the VM, share "node" included. Drive mounts do not count.' }, max_total_mounts_per_sandbox: { type: 'integer', description: 'Mounts per sandbox of any engine.' }, node_share: { type: 'boolean', description: 'Always false, kept for compatibility: a share "node" mount of a Disk runs private and counts toward max_mounts_per_sandbox.' }, subdir_max_bytes: { type: 'integer', description: 'The older name of sub_path_max_bytes; the same number.' }, used_volumes: { type: 'integer' },
        used_stored_bytes: { type: 'integer', description: 'Against max_stored_bytes: the live volumes\' unique bytes (last sweep) plus open write and upload reservations.' },
        sub_path_max_bytes: { type: 'integer', description: 'The folder cap: the sum of file sizes the file API puts into a folder a sandbox mounts by sub_path, at most max_bytes_per_volume. A file-API write that would take a mounted folder past it: 422 sub_path_too_large, limit "sub_path_bytes". A larger folder still mounts.' },
        max_file_bytes: { type: 'integer', description: 'One file, at most (the volume size). An upload plan naming a larger one: 413 file_too_large.' },
        single_put_max_bytes: { type: 'integer', description: 'One PUT files/content body, at most (413 payload_too_large). Larger files use the upload protocol.' },
        max_request_body_bytes: { type: 'integer', description: 'The API server\'s cap on any request body.' },
        upload: {
          type: 'object',
          properties: {
            max_files: { type: 'integer' }, max_blocks: { type: 'integer' }, block_bytes: { type: 'integer' },
            max_in_progress: { type: 'integer', description: 'Plans in progress per organization on one gateway; past it 429 rate_limited.' },
            lease_seconds: { type: 'integer', description: 'A plan lapses this long after its last block.' },
          },
          required: ['max_files', 'max_blocks', 'block_bytes', 'max_in_progress', 'lease_seconds'],
        },
        file_requests_per_second: { type: ['number', 'null'], description: 'The file API request rate this organization is held to (429 rate_limited past it). null = none.' },
        transfer: ref('VolumeTransfer'),
      },
      required: ['max_volumes', 'max_bytes_per_volume', 'used_volumes', 'sub_path_max_bytes', 'max_file_bytes', 'single_put_max_bytes', 'upload', 'transfer'],
    },
  },
  'PUT /v1/volumes/{v}': { '200': ref('Volume'), '201': ref('Volume'), '400': ref('ApiError'), '409': ref('ApiError') },
  'GET /v1/volumes/{v}': { '200': ref('VolumeDetail'), '404': ref('ApiError') },
  'GET /v1/volumes/{v}/source': { '200': { allOf: [ref('VolumeSource'), { type: 'object', properties: { runs: { type: 'array', items: ref('VolumeSourceRun'), description: 'Only with include=runs: sync runs, newest first.' } } }] }, '404': ref('ApiError') },
  'POST /v1/volumes/{v}/source': { '201': ref('VolumeSource'), '400': ref('ApiError'), '403': ref('ApiError'), '409': ref('ApiError'), '429': ref('ApiError') },
  'DELETE /v1/volumes/{v}/source': { '200': { type: 'object', properties: { id: { type: 'string' }, disconnected: { type: 'boolean' } }, required: ['id', 'disconnected'] }, '404': ref('ApiError') },
  'POST /v1/volumes/{v}/source/test': { '200': { type: 'object', properties: { ok: { type: 'boolean' }, objects_found: { type: 'integer' }, more: { type: 'boolean' } }, required: ['ok'] }, '403': ref('ApiError'), '404': ref('ApiError') },
  'POST /v1/volumes/sources/test': { '200': { type: 'object', properties: { ok: { type: 'boolean' }, objects_found: { type: 'integer' }, more: { type: 'boolean' } }, required: ['ok'] }, '400': ref('ApiError'), '403': ref('ApiError'), '429': ref('ApiError') },
  'POST /v1/volumes/{v}/source/sync': { '202': ref('VolumeSourceRun'), '404': ref('ApiError'), '409': ref('ApiError') },
  'POST /v1/volumes/{v}/source/cancel': { '200': ref('VolumeSourceRun'), '404': ref('ApiError'), '409': ref('ApiError') },
  'GET /v1/volumes/{v}/source/runs': { '200': { type: 'object', properties: { runs: { type: 'array', items: ref('VolumeSourceRun') } }, required: ['runs'] } },
  'PATCH /v1/volumes/{v}': { '200': ref('Volume'), '400': ref('ApiError'), '409': ref('ApiError') },
  'DELETE /v1/volumes/{v}': { '204': { type: 'null' }, '404': ref('ApiError'), '409': ref('ApiError') },
  'POST /v1/volumes/{v}/heartbeat': { '204': { type: 'null' } },
  'GET /v1/volumes/{v}/usage': { '200': { type: 'object', description: 'What the volume holds now. A Disk answers from its head commit; a Drive counts its files (null with too_large past 20,000 entries).', properties: { used_bytes: { type: ['integer', 'null'] }, file_count: { type: ['integer', 'null'] }, last_change_at: { type: ['string', 'null'], description: 'Disk: the last commit. Drive: the newest change time of any file or folder.' }, too_large: { type: 'boolean' } }, required: ['used_bytes', 'file_count', 'last_change_at', 'too_large'] } },
  'GET /v1/volumes/{v}/mounts': { '200': { type: 'object', properties: { mounts: { type: 'array', items: ref('VolumeMount') } }, required: ['mounts'] } },
  'GET /v1/volumes/{v}/health': {
    '200': {
      type: 'object',
      description: 'Why a volume is stuck: its gateway lock, open intents, merge queue, mounts and fast-acked blocks, with a verdict. Read-only.',
      properties: {
        volume_id: { type: 'string' },
        status: { type: 'string', enum: ['ok', 'degraded', 'stuck'] },
        reason: { type: ['string', 'null'], description: 'The code of the worst reason; null when ok.' },
        reasons: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              code: { type: 'string', description: 'gateway_lock_held, upload_intent_stale, write_intent_stale, commit_intent_stale, merge_queue_stalled, merge_backing_off, merge_job_parked, mount_stuck_pending, mount_stuck_pulling, mount_stuck_unmounting, mount_unflushed, mount_lost, mount_failed, mount_held, mount_stale, fast_ack_blocks_stuck, fast_ack_lost, mount_fenced_writes_dropped, mount_host_lost_writes_dropped, ext4_fast_commit_on, ext4_files_api_refused, gateway_unhealthy, gateway_probe_failed' },
              severity: { type: 'string', enum: ['stuck', 'degraded', 'notice'] },
              message: { type: 'string' },
              since: { type: ['string', 'null'], format: 'date-time' },
              age_seconds: { type: ['integer', 'null'] },
              ref: { type: 'object', additionalProperties: true },
            },
            required: ['code', 'severity', 'message', 'since', 'age_seconds'],
          },
        },
        checked_at: { type: 'string', format: 'date-time' },
        head: { type: 'object', additionalProperties: true },
        gateway: { type: 'object', additionalProperties: true, description: 'host_id, healthy, probe (ok|skipped|unsupported|unreachable), lock {source (gateway|inferred), held, holder, waiters}.' },
        intents: { type: 'object', additionalProperties: true },
        merge_queue: { type: 'object', additionalProperties: true },
        mounts: { type: 'object', additionalProperties: true },
        pending_blocks: { type: 'object', additionalProperties: true },
      },
      required: ['volume_id', 'status', 'reason', 'reasons', 'checked_at', 'head', 'gateway', 'intents', 'merge_queue', 'mounts', 'pending_blocks'],
    },
    '404': ref('ApiError'),
  },
  'POST /v1/volumes/{v}/commit': {
    '200': { type: 'object', properties: { commit_id: { type: 'string', description: 'The head commit that holds every commit below: wait on it.' }, head_commit_id: { type: 'string' }, commits: { type: 'array', items: { type: 'object', properties: { mount_id: { type: 'string' }, sandbox_id: { type: 'string' }, commit_id: { type: 'string' }, outcome: { type: 'string' } } } } }, required: ['commit_id', 'head_commit_id', 'commits'] },
    '202': { type: 'object', description: 'A commit is still running: POST again with these command_ids to keep waiting. Answered only to a request that sends Prefer: respond-async; others are held up to 55 s, then get the retryable 503 commit_failed with reason commit_pending and the command_ids to POST again with.', properties: { state: { type: 'string', enum: ['running'] }, command_ids: { type: 'array', items: { type: 'string' } }, commits: { type: 'array', items: { type: 'object', properties: { mount_id: { type: 'string' }, sandbox_id: { type: 'string' }, command_id: { type: 'string' } } } } }, required: ['command_ids'] },
    '503': ref('ApiError'),
  },
  'GET /v1/volumes/{v}/wait': { '200': { type: 'object', properties: { commit_id: { type: 'string' }, head_commit_id: { type: ['string', 'null'] }, applied: { type: 'boolean' }, mounts: { type: 'array', items: { type: 'object', properties: { mount_id: { type: 'string' }, sandbox_id: { type: 'string' }, mounted_commit_id: { type: ['string', 'null'] }, applied: { type: 'boolean' } } } } }, required: ['commit_id', 'applied', 'mounts'] }, '408': ref('ApiError') },
  'GET /v1/volumes/{v}/mounts/{mount}/wait': { '200': { type: 'object', properties: { commit_id: { type: 'string' }, head_commit_id: { type: ['string', 'null'] }, applied: { type: 'boolean' }, mounts: { type: 'array', items: { type: 'object', properties: { mount_id: { type: 'string' }, sandbox_id: { type: 'string' }, mounted_commit_id: { type: ['string', 'null'] }, applied: { type: 'boolean' } } } } }, required: ['commit_id', 'applied', 'mounts'] }, '408': ref('ApiError') },
  'GET /v1/volumes/{v}/commits': {
    '200': { type: 'object', properties: { commits: { type: 'array', items: ref('VolumeCommit') }, next_cursor: { type: ['string', 'null'] } }, required: ['commits', 'next_cursor'] },
  },
  'GET /v1/volumes/{v}/commits/{ref}': { '200': ref('VolumeCommit'), '404': ref('ApiError') },
  'GET /v1/volumes/{v}/tags': { '200': { type: 'object', properties: { tags: { type: 'array', items: ref('VolumeTag') } }, required: ['tags'] } },
  'PUT /v1/volumes/{v}/tags/{tag}': { '200': ref('VolumeTag') },
  'DELETE /v1/volumes/{v}/tags/{tag}': { '204': { type: 'null' } },
  'POST /v1/volumes/{v}/convert': {
    '200': { type: 'object', description: 'dry_run: the volume can be converted.', properties: { dry_run: { type: 'boolean' }, volume_id: { type: 'string' }, to: { type: 'string' }, eligible: { type: 'boolean' }, logical_bytes: { type: 'integer' }, file_count: { type: 'integer' } }, required: ['dry_run', 'volume_id', 'eligible'] },
    '202': ref('VolumeConvertRun'),
    '409': ref('ApiError'),
    '503': ref('ApiError'),
  },
  'GET /v1/volumes/{v}/convert': { '200': ref('VolumeConvertRun') },
  'POST /v1/volumes/{v}/restore': { '200': ref('VolumeCommit') },
  'POST /v1/volumes/{v}/fork': { '201': ref('Volume') },
  'POST /v1/volumes/{v}/redactions': {
    '200': ref('VolumeRedaction'),
    '202': { ...ref('VolumeRedaction'), description: 'Still running after 600 s: poll GET …/redactions/{id}.' },
    '400': ref('ApiError'), '404': ref('ApiError'), '409': ref('ApiError'), '410': ref('ApiError'), '422': ref('ApiError'),
    '502': { ...ref('ApiError'), description: 'redaction_failed: the host could not finish it. Nothing changed; the record is in redaction.' }, '503': ref('ApiError'),
  },
  'GET /v1/volumes/{v}/redactions/{id}': { '200': ref('VolumeRedaction'), '404': ref('ApiError') },
  'GET /v1/volumes/{v}/files': {
    '200': {
      type: 'object',
      properties: { entries: { type: 'array', items: ref('FileEntry') }, next_cursor: { type: ['string', 'null'] }, commit_id: { type: 'string' } },
      required: ['entries', 'next_cursor', 'commit_id'],
    },
  },
  'GET /v1/volumes/{v}/diff': {
    '200': {
      type: 'object',
      description: 'The file-level changes between two commits, compared from their indexes (no file data is read). Sorted by path; page with next_cursor.',
      properties: {
        from_commit_id: { type: 'string' }, to_commit_id: { type: 'string' },
        changes: { type: 'array', items: ref('VolumeDiffChange') },
        next_cursor: { type: ['string', 'null'] },
      },
      required: ['from_commit_id', 'to_commit_id', 'changes', 'next_cursor'],
    },
    '400': ref('ApiError'), '404': ref('ApiError'),
  },
  'GET /v1/volumes/{v}/files/stat': { '200': { allOf: [ref('VolumeStat'), { type: 'object', properties: { usage: { allOf: [ref('VolumeFolderUsage')], description: 'Only with include=usage (Disks): the folder\'s size against the folder-mount cap.' } } }] }, '404': ref('ApiError'), '422': ref('ApiError') },
  'GET /v1/volumes/{v}/files/usage': { '200': ref('VolumeFolderUsage'), '404': ref('ApiError') },
  'GET /v1/volumes/{v}/files/content': { '200': { type: 'string', format: 'binary' }, '206': { type: 'string', format: 'binary' } },
  'PUT /v1/volumes/{v}/files/content': {
    '201': { allOf: [ref('CommitResult'), { type: 'object', properties: { path: { type: 'string' }, size: { type: 'integer' }, version: { type: 'string' } } }] },
    '409': ref('ApiError'), '412': ref('ApiError'), '413': ref('ApiError'),
  },
  'POST /v1/volumes/{v}/files/upload': {
    '200': {
      type: 'object',
      properties: {
        upload_id: { type: 'string' }, missing: { type: 'array', items: { type: 'string' } }, expires_at: { type: 'string' },
        reserved_bytes: { type: 'integer', description: 'Bytes of the missing blocks, held against the stored-bytes budget until the upload commits or ends.' },
        codecs: { type: 'array', items: { type: 'string' }, description: 'Block encodings accepted besides raw (send with x-pt-block-codec).' },
        removes: { type: 'integer', description: 'How many paths of removes the plan holds. An API that predates removes leaves it out: a client that sent removes and reads no count must cancel the plan, which would commit without them.' },
        base_id: { type: 'string', description: 'The base_id the request named, echoed only then: the plan was checked against it. An API that does not check base_id leaves it out: a client that sent base_id and reads none must cancel the plan.' },
      },
      required: ['upload_id', 'missing', 'expires_at'],
    },
    '400': ref('ApiError'),
    '403': { ...ref('ApiError'), description: 'quota_exceeded, limit names which. bytes: the plan\'s files are larger than the volume, or, without overwrite, what the volume holds less what the plan\'s removes free, plus what it writes, is (used, max, requested; the message says what the removes free, "at least" when the gateway\'s count stopped at a bound: 100,000 paths or 262,144 extents). stored_bytes: the volume\'s or the organization\'s stored-bytes budget (scope). organization_suspended: the organization is suspended. Nothing was planned.' } as JSON,
    '404': { ...ref('ApiError'), description: 'commit_not_found: base_id names no commit of this volume (a malformed id, a tag or "head" included; ref names it), as GET /v1/volumes/{v}/commits/{ref} answers. Nothing was planned.' } as JSON,
    '409': { ...ref('ApiError'), description: 'head_moved: base_id is a commit of this volume but not its head (head_commit_id names the head), or a merge is queued or running on the volume (merge_pending: true). path_exists: without overwrite, a file the plan writes exists at its base and is not removed by it (paths names up to 1000). removes_unsupported: the plan names removes and the volume\'s gateway cannot apply them. Nothing was planned.' } as JSON,
    '413': { ...ref('ApiError'), description: 'file_too_large: a file of the plan is larger than the volume (limit file_bytes; path names it). payload_too_large: the request body is over the API\'s cap (max_request_body_bytes in GET /v1/volumes/limits). Nothing was planned.' } as JSON,
    '429': { ...ref('ApiError'), description: 'rate_limited, with Retry-After. The organization holds every upload in progress its volume gateway allows (reason org_uploads; uploads names them; next_lapse_seconds; upload.max_in_progress in GET /v1/volumes/limits), or it is past its volume file request rate (retry_after; file_requests_per_second) or its write request rate (bucket org_mutation). Nothing was planned.' } as JSON,
  },
  'PUT /v1/volumes/{v}/files/upload/{uploadId}/blocks/{sha}': { '204': { type: 'null' } },
  'GET /v1/volumes/{v}/files/upload': {
    '200': {
      type: 'object',
      properties: {
        uploads: {
          type: 'array',
          items: {
            type: 'object',
            properties: { upload_id: { type: 'string' }, created_at: { type: 'string' }, expires_at: { type: 'string' }, reserved_bytes: { type: 'integer' } },
            required: ['upload_id', 'created_at', 'expires_at', 'reserved_bytes'],
          },
        },
      },
      required: ['uploads'],
    },
  },
  'DELETE /v1/volumes/{v}/files/upload/{uploadId}': {
    '200': {
      type: 'object',
      properties: { upload_id: { type: 'string' }, cancelled: { type: 'boolean' }, staged_bytes: { oneOf: [{ type: 'integer' }, { type: 'null' }] } },
      required: ['upload_id', 'cancelled'],
    },
    '404': ref('ApiError'), '409': ref('ApiError'),
  },
  'POST /v1/volumes/{v}/files/upload/{uploadId}/commit': {
    '200': { allOf: [ref('CommitResult'), { type: 'object', properties: {
      files: { type: 'integer' },
      on_behalf_of: { oneOf: [ref('OnBehalfOf'), { type: 'null' }], description: 'Read from the commit that commit_id names, never taken from this call. The commit this call landed: the pair it recorded. A commit an earlier call of the same upload landed (a repeated call): that call\'s pair, whatever this call sent. outcome noop: no commit is recorded, and this is the pair of the commit left alone (the head, or the commit the upload was planned on when another write moved the head since), not the pair this call sent.' },
      message: { type: ['string', 'null'], description: 'Paired with on_behalf_of: read from the same commit.' },
    } }] },
    '400': { ...ref('ApiError'), description: 'base_mismatch: base_id is not the commit the upload was planned on (base_id and plan_base_id name both); nothing changed and the upload is kept. bad_request: the body or base_id is not valid.' } as JSON,
    '404': ref('ApiError'),
    '409': { ...ref('ApiError'), description: 'head_moved: the upload is bound to a base (the plan\'s or this call\'s base_id) and the volume\'s head is not that commit (head_commit_id names the head), or a merge is pending (merge_pending: true); nothing changed, upload_released is true, and every later call of the upload answers head_moved. path_not_found: a path the plan removes does not exist at its base (path names it); upload_released is true and nothing changed. path_exists and the other refusals of a path keep their codes.' } as JSON,
  },
  'POST /v1/volumes/{v}/files/copy': { '200': ref('CommitResult') },
  'POST /v1/volumes/{v}/files/move': { '200': { oneOf: [ref('CommitResult'), ref('SharedfsFileWrite')], description: 'A Disk answers a CommitResult, a Drive a SharedfsFileWrite (outcome moved).' } },
  'POST /v1/volumes/{v}/files/folder': {
    '201': {
      description: 'A Disk answers a CommitResult with files and path. It has no on_behalf_of and no message: GET /v1/volumes/{v}/commits returns the pair a commit recorded. A Drive answers a SharedfsFileWrite (outcome created).',
      oneOf: [
        { allOf: [ref('CommitResult'), { type: 'object', properties: { files: { type: 'integer' }, path: { type: 'string' } } }] },
        ref('SharedfsFileWrite'),
      ],
    },
  },
  'POST /v1/volumes/{v}/files/symlink': { '201': ref('SharedfsFileWrite') },
  'PATCH /v1/volumes/{v}/files': { '200': { allOf: [ref('SharedfsFileWrite'), { type: 'object', properties: { type: { type: 'string' }, size: { type: 'integer' }, mtime: { type: 'integer' }, mode: { type: 'integer' }, version: { type: 'string' } } }], description: 'outcome updated, with the entry as it now is.' } },
  'DELETE /v1/volumes/{v}/files': { '200': { oneOf: [ref('CommitResult'), ref('SharedfsFileWrite')], description: 'A Disk answers a CommitResult, a Drive a SharedfsFileWrite (outcome removed).' } },
  'GET /v1/sandboxes/{id}/volumes': { '200': { type: 'object', properties: { mounts: { type: 'array', items: ref('VolumeMount') } }, required: ['mounts'] } },
  'GET /v1/sandboxes/{id}/volumes/{mount}': { '200': ref('VolumeMount') },
  'POST /v1/sandboxes/{id}/volumes/{mount}': { '201': ref('VolumeMount'), '202': ref('VolumeMount'), '409': ref('ApiError') },
  'DELETE /v1/sandboxes/{id}/volumes/{mount}': {
    '200': { type: 'object', properties: { commit: { oneOf: [ref('CommitResult'), { type: 'null' }] } }, required: ['commit'] },
    '409': ref('ApiError'),
  },
  'POST /v1/sandboxes/{id}/volumes/{mount}/commit': {
    '200': ref('CommitResult'),
    '202': { type: 'object', description: 'The commit is still running (or wait was false): POST again with this command_id to keep waiting. Answered after the wait only to a request that sends Prefer: respond-async; others are held up to 75 s, then get the retryable 503 commit_failed with reason commit_pending and the command_id to POST again with.', properties: { command_id: { type: 'string' }, state: { type: 'string', enum: ['running'] } }, required: ['command_id'] },
    '409': ref('ApiError'), '503': ref('ApiError'),
  },
  'POST /v1/sandboxes/{id}/volumes/{mount}/pull': {
    '200': {
      type: 'object',
      properties: {
        commit: { oneOf: [ref('CommitResult'), { type: 'null' }] },
        head_commit_id: { type: 'string' }, mounted_commit_id: { type: 'string' }, generation: { type: 'integer' },
      },
      required: ['commit', 'head_commit_id', 'mounted_commit_id', 'generation'],
    },
    '202': { type: 'object', description: 'The pull is still running: POST again with this command_id to keep waiting. Answered after the wait only to a request that sends Prefer: respond-async; others are held up to 75 s, then get the retryable 503 commit_failed with reason pull_pending and the command_id to POST again with. A pull sent while the mount is already pulling waits on that pull.', properties: { command_id: { type: 'string' }, state: { type: 'string', enum: ['running'] } }, required: ['command_id'] },
    '409': ref('ApiError'), '503': ref('ApiError'),
  },
  'GET /v1/browsers/events': { '200': ref('BrowserEventPage') },
  'GET /v1/browsers/{id}/events': { '200': ref('BrowserEventPage') },
  'GET /v1/regions': { '200': { type: 'array', items: ref('Region') } },
  'GET /v1/gpu/capacity': { '200': ref('GpuCapacity') },
  'GET /v1/volumes/{v}/s3-config': { '200': { type: 'object', properties: { cors: { type: 'array', items: { type: 'object' } }, lifecycle: { type: 'array', items: { type: 'object' } }, upload: { type: 'object' } } }, '404': ref('ApiError') },
  'PUT /v1/volumes/{v}/s3-config': { '200': { type: 'object', properties: { cors: { type: 'array', items: { type: 'object' } }, lifecycle: { type: 'array', items: { type: 'object' } }, upload: { type: 'object' } } }, '400': ref('ApiError'), '404': ref('ApiError') },
  'PATCH /v1/volumes/{v}/s3-config': { '200': { type: 'object', properties: { cors: { type: 'array', items: { type: 'object' } }, lifecycle: { type: 'array', items: { type: 'object' } }, upload: { type: 'object' } } }, '400': ref('ApiError'), '404': ref('ApiError') },
  'POST /v1/volumes/s3-credentials': { '200': { type: 'object', description: 'bucket and every field after it: only for a credential made with volume.', properties: { access_key_id: { type: 'string', description: 'For a credential made with volume: starts with PTV1, or PTV2 when it has read_only_keys. Treat the rest as opaque.' }, secret_access_key: { type: 'string' }, endpoint: { type: 'string' }, region: { type: 'string' }, bucket: { type: ['string', 'null'], description: 'The volume\'s name.' }, prefix: { type: 'string' }, access: { type: 'string', enum: ['read', 'read-write'] }, expires_at: { type: 'string', format: 'date-time' }, max_object_bytes: { type: 'integer' }, content_types: { type: 'array', items: { type: 'string' } }, volume_id: { type: 'string', description: 'Only with read_only_keys.' }, read_only_keys: { type: 'array', items: { type: 'string' } } }, required: ['access_key_id', 'secret_access_key', 'endpoint', 'region'] }, '400': ref('ApiError'), '404': ref('ApiError') },
  'DELETE /v1/webhooks/{id}': { '200': { type: 'object', properties: { ok: { type: 'boolean' } } }, '403': ref('ApiError'), '404': ref('ApiError') },
  'GET /v1/me': { '200': ref('Identity') },
  'GET /health': { '200': ref('Health') },
};

// ── query params: "METHOD path" -> [ parameter objects ] ──
const q = (name: string, type = 'string', required = false, extra: JSON = {}): JSON =>
  ({ name, in: 'query', required, schema: { type, ...extra } });
const putFileMode = q('mode', 'string', false, {
  description: 'Octal permission bits (e.g. `0755`), applied to the file whether it is new or not. Without it a new file is 0644 '
    + 'and an existing file keeps its mode. The response `mode` is the mode the file has after the write. Not octal, or over 7777: 400 invalid_mode.',
});

const putFileStream = q('stream', 'string', false, {
  enum: ['true'],
  description: 'For a scratch file you remove if the write fails: the guest writes the bytes as they arrive instead of after the '
    + 'whole body, so a large write takes about the upload\'s time rather than the upload plus the copy into the sandbox. Needs '
    + 'Content-Length. A failed upload can leave the file partly written (a plain write never touches the file before the body '
    + 'is whole). The response carries `streamed: true` when it streamed; a control plane without it ignores the parameter. '
    + 'The SDKs send it for the parts of a write over one request\'s limit.',
});


// PUT files/content and DELETE files carry on_behalf_of and message in the
// query: the PUT's body is the file, a DELETE has none.
const ATTRIBUTION_QUERY: JSON[] = [
  q('on_behalf_of_kind', 'string', false, { minLength: 1, maxLength: 32, description: 'Disks: who the write is for (on_behalf_of.kind on the commit). Send on_behalf_of_kind, on_behalf_of_id and on_behalf_of_label together, or none. Each follows the rules of the OnBehalfOf field it sets.' }),
  q('on_behalf_of_id', 'string', false, { minLength: 1, maxLength: 128, description: 'Disks: on_behalf_of.id on the commit.' }),
  q('on_behalf_of_label', 'string', false, { minLength: 1, maxLength: 200, description: 'Disks: on_behalf_of.label on the commit.' }),
  q('message', 'string', false, { minLength: 1, maxLength: 2000, description: 'Disks: why, recorded as the commit\'s message. Not blank; no control characters except newline and tab. The encoded request line and headers must stay under 16 KiB (431 otherwise): send a long non-ASCII message in an upload\'s JSON body.' }),
];

const WAIT_FOR_LIVE = q('wait_for_state', 'string', false, { enum: ['live'], description: 'Answer when the release that this queues has ended, or after 20 minutes. Without it the answer comes at once.' });
/** Which lines, for every route over an app's saved logs. */
const LOG_FILTERS: JSON[] = [
  q('q', 'string', false, { maxLength: 256, description: 'Plain text the line has, in any case. A trace id or a VM\'s id also finds the lines of that trace or VM.' }),
  q('level', 'string', false, { description: '`info`, `warn`, `error`, or several with commas.' }),
  q('vm', 'string', false, { description: 'Lines of this VM.' }),
  q('release', 'integer', false, { minimum: 1, description: 'Lines of the release with this number.' }),
  q('trace', 'string', false, { description: 'Lines with this trace id, 32 hex digits.' }),
];

const appPage = (maximum: number): JSON[] => [
  q('limit', 'integer', false, { minimum: 1, maximum, default: maximum, description: 'How many on a page.' }),
  q('cursor', 'string', false, { description: 'The `next_cursor` of the page before.' }),
];
export const QUERY_PARAMS: Record<string, JSON[]> = {
  'POST /v1/apps/{id}/deploy-hook/run': [q('key', 'string', false, { description: 'The key of the hook. Or send it as `Authorization: Bearer`, which counts alone when both are there.' })],
  'GET /v1/deploy/plan': [
    q('repo', 'string', true, { description: 'A public GitHub repository, `owner/name` or its github.com URL.' }),
    q('ref', 'string', false, { description: 'A branch or a tag. Without it, the default branch.' }),
    q('dir', 'string', false, { description: 'The folder that holds `platinum.json`. Without it, the root.' }),
  ],
  'GET /v1/apps': appPage(200), 'GET /v1/apps/deployments': appPage(100),
  'POST /v1/apps': [WAIT_FOR_LIVE], 'POST /v1/apps/templates/{id}/deploy': [WAIT_FOR_LIVE],
  'PATCH /v1/apps/{id}': [WAIT_FOR_LIVE],
  'POST /v1/apps/{id}/deploy': [WAIT_FOR_LIVE],
  'POST /v1/apps/{id}/rollback': [WAIT_FOR_LIVE],
  'GET /v1/apps/{id}/deployments/{d}/logs': [q('cursor', 'integer', false, { minimum: 0, default: 0, description: 'The `cursor` of the last answer. Without it, from the start.' })],
  'GET /v1/apps/connections/{cid}/repos': [
    q('q', 'string', false, { description: 'Only those with this in their name, in any case.' }),
    q('cursor', 'integer', false, { minimum: 1, maximum: 100000, description: 'The `next_cursor` of the page before.' }),
  ],
  'GET /v1/apps/{id}/logs': [q('lines', 'integer')],
  'GET /v1/apps/{id}/vms/{vm}/logs': [q('lines', 'integer')],
  'GET /v1/apps/{id}/logs/search': [
    q('since', 'string', false, { format: 'date-time', description: 'Default: an hour before `until`. At most 31 days before it.' }),
    q('until', 'string', false, { format: 'date-time', description: 'Default: now.' }),
    ...LOG_FILTERS,
    q('limit', 'integer', false, { minimum: 1, maximum: 1000, description: 'Default 200.' }),
    q('cursor', 'string', false, { description: '`older` of the answer before. It holds the time range, so `since` and `until` have no effect with it.' }),
    q('tail', 'string', false, { description: '`tail` of an answer before: what came in since. Not with `since`, `until` or `cursor`.' }),
  ],
  'GET /v1/apps/{id}/logs/summary': [
    q('since', 'string', false, { format: 'date-time', description: 'Default: an hour before `until`. At most 31 days before it.' }),
    q('until', 'string', false, { format: 'date-time', description: 'Default: now.' }),
    ...LOG_FILTERS,
  ],
  'GET /v1/apps/{id}/requests': [
    q('range', 'string', false, { enum: ['1h', '6h', '24h', '7d', '30d'], description: 'Default 1h.' }),
    q('vm', 'string', false, { description: 'What this VM answered. None of a static site\'s.' }),
    q('release', 'integer', false, { minimum: 1, description: 'What the release with this number answered.' }),
  ],
  'GET /v1/apps/{id}/metrics': [
    q('range', 'string', false, { enum: ['1h', '6h', '24h', '7d', '30d'], description: 'Default 1h.' }),
    q('vm', 'string', false, { description: 'What this VM used, one that is gone too.' }),
  ],
  'GET /v1/apps/{id}/traces': [
    q('since', 'string', false, { format: 'date-time', description: 'Requests that began after this. Default: an hour before `until`. At most 31 days before it.' }),
    q('until', 'string', false, { format: 'date-time', description: 'Default: now.' }),
    q('min_ms', 'integer', false, { minimum: 0, description: 'Requests that took this long or longer.' }),
    q('errors', 'string', false, { enum: ['true', 'false'], description: '`true`: failed ones only.' }),
    q('route', 'string', false, { maxLength: 256, description: 'One of `routes`.' }),
    q('vm', 'string', false, { description: 'Requests this VM served.' }),
    q('release', 'integer', false, { minimum: 1, description: 'Requests the release with this number served.' }),
    q('sort', 'string', false, { enum: ['new', 'slow'], description: 'The newest first (default) or the slowest.' }),
    q('limit', 'integer', false, { minimum: 1, maximum: 100, description: 'Default 50.' }),
    q('cursor', 'string', false, { description: '`older` of the answer before. It holds the time range and the order, so `since`, `until` and `sort` have no effect with it.' }),
  ],
  'GET /v1/apps/{id}/traces/{trace}': [q('span', 'string', false, { description: 'The request it is opened at, 16 hex digits: `span` of a row in the list. A trace can hold several. It is here even where not all of the trace is.' })],
  'GET /v1/runners/live': [
    q('regions', 'string', false, { description: '`all` counts every region the organization may use; without it, this region only.' }),
  ],
  'GET /v1/runners/jobs/{id}/logs': [
    q('format', 'string', false, { enum: ['text'], description: '`text` answers the bare log; without it, JSON.' }),
    q('tail', 'integer', false, { enum: [0, 1], description: 'A log is at most 8 MiB in an answer. `1` keeps the end of a longer one, where a failure usually is; without it, the start. `kept` in JSON and the `x-log-kept` header say what the answer holds: `all`, `head` or `tail`.' }),
  ],
  'GET /v1/browsers': [
    q('limit', 'integer', false, { minimum: 1, maximum: 200, description: 'Default 50.' }), q('offset', 'integer', false, { minimum: 0 }),
    q('regions', 'string', false, { description: '`all` lists the browsers of every region; `local` only this one. Without it, an organization enabled for several regions sees all of them.' }),
  ],
  'GET /v1/browsers/profiles': [
    q('limit', 'integer', false, { minimum: 1, maximum: 200, description: 'Default 50.' }), q('offset', 'integer', false, { minimum: 0 }),
    q('external_id', 'string', false, { maxLength: 128, description: 'Only the profile with this external_id. Needs the organization\'s browserAccounts grant: 403 browser_accounts_not_enabled without it.' }),
  ],
  'GET /v1/browsers/signing-keys': [q('limit', 'integer', false, { minimum: 1, maximum: 200, description: 'Default 50.' }), q('offset', 'integer', false, { minimum: 0 })],
  'POST /v1/browsers/{id}/uploads': [q('name', 'string', false, { minLength: 1, maxLength: 255, description: 'The file\'s name in the browser. Required for a raw body; for multipart, it replaces the part\'s filename.' })],
  'GET /v1/browsers/extensions': [q('limit', 'integer', false, { minimum: 1, maximum: 200, description: 'Default 50.' }), q('offset', 'integer', false, { minimum: 0 })],
  'POST /v1/browsers/extensions': [
    q('name', 'string', false, { minLength: 1, maxLength: 64, description: 'A name of your own; default: the manifest\'s.' }),
    q('allow_permissions', 'string', false, { description: 'Comma-separated dangerous permissions you allow it: debugger, nativeMessaging, proxy, privacy.' }),
  ],
  'GET /v1/browsers/credentials': [q('limit', 'integer', false, { minimum: 1, maximum: 200, description: 'Default 50.' }), q('offset', 'integer', false, { minimum: 0 })],
  'GET /v1/inference/usage': [q('hours', 'integer', false, { minimum: 1, maximum: 2160, description: 'Window in hours (default 720 = 30 days).' })],
  'GET /v1/billing/events': [
    q('cursor', 'string', false, { description: 'The `cursor` of the last event you processed.' }),
    q('event_type', 'string', false, { description: 'Only this meter, e.g. `volume.storage` or `sandbox.residential_proxy`.' }),
    q('include', 'string', false, { description: 'Comma-separated. `app`: each event names the app its sandbox is a VM of (`app`). `browser`: each event names the browser its sandbox runs (`browser`), with its metadata. Needs the organization\'s browserAccounts grant: 403 browser_accounts_not_enabled without it.' }),
    q('limit', 'integer', false, { minimum: 1, maximum: 500, description: 'Default 100.' }),
  ],
  'GET /v1/billing/volume-usage': [
    q('since_ms', 'integer', false, { description: 'Window start, epoch ms (default 30 days ago).' }),
    q('until_ms', 'integer', false, { description: 'Window end, epoch ms (default now).' }),
    q('limit', 'integer', false, { minimum: 1, maximum: 1000, description: 'Resources listed (default 200). Totals always cover the whole window.' }),
  ],
  // api/browserEvents.ts: the same three on both. The org's list stops 5 s before now (events.ts EVENTS_SETTLE_MS).
  'GET /v1/browsers/events': [
    q('limit', 'integer', false, { minimum: 1, maximum: 200, description: 'Default 50.' }),
    q('cursor', 'string', false, { description: 'next_cursor from the previous page.' }),
    q('since', 'string', false, { format: 'date-time', description: 'Only events at or after this time. Never older than 7 days. This list leaves out the last 5 seconds, so an event stored a moment after a later one still shows before it: read again for newer events.' }),
  ],
  'GET /v1/browsers/{id}/events': [
    q('limit', 'integer', false, { minimum: 1, maximum: 200, description: 'Default 50.' }),
    q('cursor', 'string', false, { description: 'next_cursor from the previous page.' }),
    q('since', 'string', false, { format: 'date-time', description: 'Only events at or after this time. Never older than 7 days.' }),
  ],
  'POST /v1/sandboxes': [
    q('wait_for_state'), q('wait_timeout_ms', 'integer'),
  ],
  'GET /v1/sandboxes': [
    q('paginated'), q('limit', 'integer'), q('offset', 'integer'), q('state'), q('runtime'), q('worker'),
    q('name', 'string', false, { minLength: 1, maxLength: 63, description: 'Only sandboxes of exactly this name (case-sensitive): at most one per region. Deleted sandboxes are not listed. Blank, longer or given twice: 400 invalid_name.' }),
  ],
  'GET /v1/sandboxes/{id}/files': [q('path', 'string', true), q('offset', 'integer'), q('limit', 'integer')],
  'PUT /v1/sandboxes/{id}/files': [q('path', 'string', true), putFileMode, putFileStream],
  // Atomic whole-file replace: the guest writes a temp file and renames it over
  // the destination instead of truncating it in place — the difference a second
  // reader of a shared volume can see. Its OWN route, not a flag on the write
  // above, so a control plane that predates it 404s instead of answering with a
  // successful non-atomic write. 409 atomic_write_unsupported if the CP has the
  // route but the sandbox's guest agent predates the verb.
  'PUT /v1/sandboxes/{id}/files/atomic': [q('path', 'string', true), putFileMode],
  'DELETE /v1/sandboxes/{id}/files': [q('path', 'string', true), q('recurse')],
  'GET /v1/sandboxes/{id}/files/stat': [q('path', 'string', true)],
  'GET /v1/sandboxes/{id}/files/list': [q('path')],
  'POST /v1/sandboxes/{id}/files/mkdir': [q('path', 'string', true), q('mode')],
  'GET /v1/sandboxes/{id}/files/find': [q('path'), q('pattern'), q('max', 'integer')],
  'GET /v1/sandboxes/{id}/files/grep': [q('path'), q('pattern'), q('max', 'integer')],
  'GET /v1/sandboxes/{id}/logs': [q('source'), q('tail', 'integer')],
  'GET /v1/sandboxes/{id}/events': [q('limit', 'integer', false, { minimum: 1, maximum: 200, description: 'Default 50.' }), q('before', 'string', false, { description: 'An event id: only older events come back.' })],
  'GET /v1/sandboxes/{id}/processes/{handle}': [q('wait_ms', 'integer')],
  'GET /v1/sandboxes/{id}/processes/{handle}/logs': [
    q('stdout_offset', 'integer'), q('stderr_offset', 'integer'),
    q('limit', 'integer'), q('encoding'),
  ],
  // SSE. The offsets are where the tail STARTS, so a reconnecting client resumes
  // exactly where its last chunk ended instead of replaying the ring.
  'GET /v1/sandboxes/{id}/processes/{handle}/stream': [
    q('stdout_offset', 'integer'), q('stderr_offset', 'integer'),
    q('encoding'), q('max_seconds', 'integer'),
  ],
  'GET /v1/secrets': [q('limit', 'integer'), q('cursor')],
  'GET /v1/volumes': [q('limit', 'integer'), q('before'), q('include_temporary', 'boolean'), q('include_legacy', 'boolean'), q('include', 'string', false, { description: 'limits: add the organization\'s volume quotas and use.' })],
  'DELETE /v1/volumes/{v}': [q('missing_ok', 'boolean')],
  'GET /v1/volumes/{v}/commits': [q('limit', 'integer'), q('before'), q('include_side', 'boolean')],
  'GET /v1/volumes/{v}/health': [q('probe', 'boolean')],
  'GET /v1/volumes/{v}/wait': [q('commit'), q('timeout', 'number')],
  'GET /v1/volumes/{v}/mounts/{mount}/wait': [q('commit'), q('timeout', 'number')],
  'GET /v1/volumes/{v}/files': [q('path'), q('recursive', 'boolean'), q('limit', 'integer'), q('cursor'), q('at')],
  'GET /v1/volumes/{v}/diff': [q('from'), q('to'), q('path'), q('limit', 'integer'), q('cursor')],
  'GET /v1/volumes/{v}/files/stat': [q('path', 'string', true), q('at'), q('include', 'string', false, { description: 'usage: add a folder\'s size against the folder-mount cap (Disks).' })],
  'GET /v1/volumes/{v}': [q('include', 'string', false, { description: 'Comma-separated: usage (counted from the files), conversion (the latest Disk/Drive conversion), s3_config (the S3 bucket settings).' })],
  'GET /v1/volumes/{v}/source': [q('include', 'string', false, { description: 'runs: add the sync runs, newest first.' }), q('limit', 'integer', false, { description: 'With include=runs: at most this many (default 20, at most 100).' })],
  'GET /v1/volumes/{v}/files/usage': [q('path'), q('at')],
  'GET /v1/volumes/{v}/files/content': [q('path', 'string', true), q('at')],
  'PUT /v1/volumes/{v}/files/content': [
    q('path', 'string', true), q('overwrite', 'boolean'), q('mode'), q('mtime_ms', 'integer', false, { minimum: 0, description: 'Drives: the file\'s modification time, unix milliseconds (default now).' }),
    ...ATTRIBUTION_QUERY,
  ],
  'DELETE /v1/volumes/{v}/files': [q('path', 'string', true), q('recursive', 'boolean'), ...ATTRIBUTION_QUERY],
  'DELETE /v1/sandboxes/{id}/volumes/{mount}': [q('commit', 'boolean')],
};
// Both browser lists take the metadata filter, ahead of their paging parameters.
QUERY_PARAMS['GET /v1/browsers'].unshift(metadataFilterParam('browsers'));
QUERY_PARAMS['GET /v1/browsers/profiles'].unshift(metadataFilterParam('profiles'));

export const HEADER_PARAMS: Record<string, JSON[]> = {
  'POST /v1/apps/{id}/git-push': [
    { name: 'X-Hub-Signature-256', in: 'header', required: true, schema: { type: 'string' }, description: '`sha256=` and the HMAC-SHA256 of the body in hex, with the secret in `git_webhook` of the app. It takes the place of an API key.' },
    { name: 'X-GitHub-Event', in: 'header', required: false, schema: { type: 'string', default: 'push' }, description: '`push` or `ping`. Any other is answered and ignored.' },
  ],
  'POST /v1/browsers': [{ name: 'Idempotency-Key', in: 'header', required: false, schema: { type: 'string', minLength: 8, maxLength: 255 }, description: 'Replaying the same key returns the same browser (200) with a fresh CDP URL.' }],
  'GET /v1/volumes/{v}/files/content': [{ name: 'Range', in: 'header', required: false, schema: { type: 'string' } }],
  'PUT /v1/volumes/{v}/files/content': [{ name: 'If-Match', in: 'header', required: false, schema: { type: 'string' }, description: 'Write only while the file is at this version (the ETag a read returned, or * for any existing file); otherwise 412 and nothing is written.' }],
};

/** Operations under /v1 that take no API key: what they ask for instead is in their own description. */
const NO_API_KEY: ReadonlySet<string> = new Set(['POST /v1/apps/{id}/deploy-hook/run', 'POST /v1/apps/{id}/git-push']);
/** What the spec says of an operation's API key. */
export const apiKeyOf = (op: string): { security?: JSON[]; asks: boolean } => {
  const path = op.slice(op.indexOf(' ') + 1);
  if (NO_API_KEY.has(op)) return { security: [], asks: false };
  return path.startsWith('/v1') || path.startsWith('/internal') ? { security: [{ bearerAuth: [] }], asks: true } : { asks: false };
};

// Operations served by a wildcard handler (`router.all('/*')`), which the live
// route table cannot name. Keyed by the wildcard's OpenAPI path; an entry is
// emitted only while that wildcard route is live, so it degrades like the
// maps above.
export const WILDCARD_OPERATIONS: Record<string, string[]> = {
  '/v1/inference/{path}': ['POST /v1/inference/chat/completions'],
};

// ── OIDC login from any CI (oidc/routes.ts) ─────────────────────────────────
// One block appended here so it merges without touching the maps above.
COMPONENTS.OidcTrust = {
  type: 'object',
  properties: {
    id: { type: 'string' }, name: { type: ['string', 'null'] }, issuer: { type: 'string' }, audience: { type: 'string' },
    subject_pattern: { type: 'string' }, claims: { type: 'object', additionalProperties: { type: 'string' } },
    scopes: { type: 'array', items: { type: 'string' } }, ttl_seconds: { type: 'integer' },
    created_by: { type: ['string', 'null'], description: 'What the trust stands on: the API key (key_...) it was made with, else the user of the dashboard session. It mints keys only while that key is live and its person is still an owner or admin.' },
    created_at: { type: 'string', format: 'date-time' },
    last_used_at: { type: ['string', 'null'], format: 'date-time' },
  },
  required: ['id', 'issuer', 'audience', 'subject_pattern', 'claims', 'scopes', 'ttl_seconds', 'created_at'],
};
REQUEST_BODIES['POST /v1/auth/oidc/trusts'] = {
  type: 'object', additionalProperties: false, required: ['issuer', 'audience', 'subject_pattern', 'scopes'],
  properties: {
    name: { type: 'string', minLength: 1, maxLength: 120 },
    issuer: { type: 'string', maxLength: 512, description: 'https issuer URL: https://token.actions.githubusercontent.com, https://gitlab.com (or a self-managed GitLab), https://agent.buildkite.com, or any OIDC issuer with a discovery document.' },
    audience: { type: 'string', maxLength: 512, description: 'The aud the CI job requests its token for; must match exactly.' },
    subject_pattern: { type: 'string', maxLength: 512, description: 'Glob on the token\'s sub (* any run of characters, ? one). On GitHub Actions, gitlab.com and Buildkite it must pin your tenant: repo:<owner>/..., project_path:<group>/..., organization:<slug>:..., or an exact-value tenant claim.' },
    claims: { type: 'object', additionalProperties: { type: 'string', maxLength: 512 }, maxProperties: 16, description: 'More claims that must match: claim name to glob.' },
    scopes: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 32, description: 'Scopes of each minted key, as for API keys.' },
    ttl_seconds: { type: 'integer', minimum: 60, maximum: 86400, default: 3600, description: 'Lifetime of each minted key.' },
  },
};
REQUEST_BODIES['POST /v1/auth/oidc/exchange'] = {
  type: 'object', additionalProperties: false, required: ['token'],
  properties: {
    token: { type: 'string', maxLength: 16384, description: 'The CI job\'s OIDC identity token (a JWT).' },
    org_id: { type: 'string', description: 'Which organization, when the token matches trusts of more than one.' },
  },
};
RESPONSES['POST /v1/auth/oidc/trusts'] = { '201': ref('OidcTrust') };
RESPONSES['GET /v1/auth/oidc/trusts'] = {
  '200': { type: 'object', properties: { trusts: { type: 'array', items: ref('OidcTrust') } }, required: ['trusts'] },
};
RESPONSES['GET /v1/auth/oidc/trusts/{id}'] = { '200': ref('OidcTrust') };
RESPONSES['DELETE /v1/auth/oidc/trusts/{id}'] = {
  '200': { type: 'object', properties: { ok: { type: 'boolean' }, keys_revoked: { type: 'integer', description: 'Live keys revoked: those the trust minted that had not expired, and the keys minted from them.' } }, required: ['ok', 'keys_revoked'] },
};
RESPONSES['POST /v1/auth/oidc/exchange'] = {
  '200': {
    type: 'object',
    properties: {
      api_key: { type: 'string', description: 'A pt_live_ key, shown once.' }, key_id: { type: 'string' },
      expires_at: { type: 'string', format: 'date-time' }, org_id: { type: 'string' },
      scopes: { type: 'array', items: { type: 'string' } }, trust_id: { type: 'string' },
    },
    required: ['api_key', 'key_id', 'expires_at', 'org_id', 'scopes', 'trust_id'],
  },
};

// ── The caller's own organization (api/auth.ts) ─────────────────────────────
REQUEST_BODIES['PATCH /v1/auth/orgs/current'] = {
  type: 'object', required: ['name'],
  properties: { name: { type: 'string', minLength: 2, maxLength: 80, description: 'The new name. The slug does not change.' } },
};
RESPONSES['PATCH /v1/auth/orgs/current'] = {
  '200': {
    type: 'object',
    properties: {
      id: { type: 'string' }, name: { type: 'string' }, slug: { type: 'string' },
      previous_name: { type: 'string', description: 'The name this call replaced.' },
      my_role: { type: 'string', description: 'Your role: `owner` or `admin`. A member with several roles has them separated by commas, such as `owner,admin`.' },
    },
    required: ['id', 'name', 'previous_name', 'slug', 'my_role'],
  },
  '400': ref('ApiError'), '403': ref('ApiError'), '404': ref('ApiError'), '410': ref('ApiError'),
};

/** The documented responses of "METHOD path", for the live document and the committed codegen spec alike. */
export function documentedResponses(key: string): Record<string, unknown> {
  const registered = RESPONSES[key];
  if (!registered) return { '200': { description: 'OK' } };
  return Object.fromEntries(Object.entries(registered).map(([status, schema]) => {
    const also = RESPONSE_ALSO[key]?.[status];
    const mediaType = RESPONSE_MEDIA_TYPES[key]?.[status] ?? 'application/json';
    return [status, { description: 'OK', ...(also ? { headers: also.headers } : {}), content: { [mediaType]: { schema }, ...also?.content } }];
  }));
}
