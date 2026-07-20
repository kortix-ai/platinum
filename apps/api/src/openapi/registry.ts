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

type JSON = Record<string, unknown>;
const ref = (name: string): JSON => ({ $ref: `#/components/schemas/${name}` });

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

// ── shared component schemas (referenced by $ref) ──
export const COMPONENTS: Record<string, JSON> = {
  ExposedPort: {
    type: 'object',
    properties: {
      port: { type: 'integer' }, url: { type: 'string' },
      token: { type: 'string' }, public: { type: 'boolean' },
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
  FsEntry: {
    type: 'object',
    properties: {
      name: { type: 'string' }, size: { type: 'integer' },
      mode: { type: 'integer' }, is_dir: { type: 'boolean' },
    },
    required: ['name', 'size', 'mode', 'is_dir'],
  },
  SandboxState: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      name: { type: ['string', 'null'] },
      orgId: { type: 'string' },
      templateId: { type: 'string' },
      hostId: { type: ['string', 'null'] },
      state: {
        type: 'string',
        enum: ['pending', 'provisioning', 'starting', 'running', 'stopping',
               'stopped', 'resuming', 'archived', 'failed-provision',
               'failed-start', 'lost', 'deleted'],
      },
      type: { type: 'string', enum: ['persistent', 'ephemeral'] },
      region: { type: ['string', 'null'] },
      datacenter: { type: ['string', 'null'] },
      agent_ready: { type: ['boolean', 'null'] },
      cpu: { type: 'integer' },
      ramMb: { type: 'integer' },
      diskGb: { type: 'integer' },
      vsockCid: { type: ['integer', 'null'] },
      internalIp: { type: ['string', 'null'] },
      exposedPorts: { type: 'array', items: { type: 'integer' } },
      metadata: { type: 'object', additionalProperties: true },
      errorMessage: { type: ['string', 'null'] },
      createdAt: { type: 'string' },
      startedAt: { type: ['string', 'null'] },
      stoppedAt: { type: ['string', 'null'] },
      deletedAt: { type: ['string', 'null'] },
    },
    required: ['id', 'name', 'state', 'cpu', 'ramMb', 'diskGb', 'createdAt'],
  },
  SandboxCreated: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      name: { type: ['string', 'null'] },
      state: { type: 'string' },
      host_id: { type: 'string' },
      via: { type: 'string' },
      warm: { type: 'boolean' },
      exposed: { type: 'array', items: ref('ExposedPort') },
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
    },
    required: ['region'],
  },
  TemplateInfo: {
    type: 'object',
    properties: {
      id: { type: 'string' }, name: { type: 'string' },
      version: { type: 'string' }, state: { type: 'string' },
    },
    required: ['id', 'name', 'state'],
  },
  Identity: {
    type: 'object',
    properties: {
      orgId: { type: 'string' },
      role: { type: 'string', enum: ['admin', 'org'] },
      userId: { type: 'string' },
      orgRole: { type: 'string', enum: ['owner', 'admin', 'member'] },
    },
    required: ['orgId', 'role'],
  },
  Health: {
    type: 'object',
    properties: { status: { type: 'string' }, ts: { type: 'string' } },
    required: ['status', 'ts'],
  },
};

// Curated create request — one canonical key per option (no dual aliases). The
// runtime CreateBody still accepts ram_mb+ramMb+env+envVars for compatibility.
const CreateRequest: JSON = {
  type: 'object',
  properties: {
    template: { type: 'string', description: 'Pre-built template name or id. Mutually exclusive with image.' },
    image: ImageSpec,
    name: { type: 'string' },
    type: { type: 'string', enum: ['persistent', 'ephemeral'] },
    region: { type: 'string' },
    cpu: { type: 'integer', minimum: 1, maximum: 16 },
    ram_mb: { type: 'integer', minimum: 128, maximum: 32768 },
    disk_gb: { type: 'integer', minimum: 1, maximum: 100 },
    gpus: { type: 'integer', minimum: 0, maximum: 8 },
    env: { type: 'object', additionalProperties: { type: 'string' } },
    volume_ids: { type: 'array', items: { type: 'string' } },
    ssh_keys: { type: 'array', items: { type: 'string' } },
    language: { type: 'string', enum: ['python', 'bash', 'node', 'sh'] },
    auto_stop_minutes: { type: 'integer', minimum: 0 },
    auto_archive_days: { type: 'integer', minimum: 0 },
    auto_delete_days: { type: 'integer', minimum: 0 },
    metadata: { type: 'object', additionalProperties: true },
    expose: {
      type: 'array', maxItems: 8,
      items: {
        type: 'object',
        properties: {
          port: { type: 'integer', minimum: 1, maximum: 65535 },
          public: { type: 'boolean' },
          ttl_seconds: { type: 'integer' },
        },
        required: ['port'],
      },
    },
  },
};

// ── request bodies (application/json), keyed "METHOD path" ──
export const REQUEST_BODIES: Record<string, JSON> = {
  'POST /v1/sandboxes': CreateRequest,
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
  'PATCH /v1/sandboxes/{id}': {
    type: 'object',
    properties: { name: { type: ['string', 'null'], description: 'Display label; null/blank clears it.' } },
  },
  'POST /v1/sandboxes/{id}/run-code': {
    type: 'object',
    properties: {
      code: { type: 'string' },
      lang: { type: 'string', enum: ['python', 'bash', 'node', 'sh'] },
      timeout_ms: { type: 'integer', minimum: 100, maximum: 300000 },
    },
    required: ['code'],
  },
  'POST /v1/sandboxes/{id}/expose': {
    type: 'object',
    properties: { port: { type: 'integer', minimum: 1, maximum: 65535 } },
    required: ['port'],
  },
};

// ── responses: "METHOD path" -> { status -> schema } ──
export const RESPONSES: Record<string, Record<string, JSON>> = {
  'POST /v1/sandboxes': { '201': ref('SandboxCreated') },
  'GET /v1/sandboxes/{id}': { '200': ref('SandboxState') },
  'GET /v1/sandboxes': {
    '200': {
      type: 'object',
      properties: {
        rows: { type: 'array', items: ref('SandboxState') },
        total: { type: 'integer' },
        offset: { type: 'integer' },
        limit: { type: 'integer' },
        has_more: { type: 'boolean' },
      },
      required: ['rows', 'total'],
    },
  },
  'POST /v1/sandboxes/{id}/exec': { '200': ref('ExecResponse') },
  'POST /v1/sandboxes/{id}/run-code': { '200': ref('ExecResult') },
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
  'GET /v1/templates': { '200': { type: 'array', items: ref('TemplateInfo') } },
  'GET /v1/regions': { '200': { type: 'array', items: ref('Region') } },
  'GET /v1/me': { '200': ref('Identity') },
  'GET /health': { '200': ref('Health') },
};

// ── query params: "METHOD path" -> [ parameter objects ] ──
const q = (name: string, type = 'string', required = false, extra: JSON = {}): JSON =>
  ({ name, in: 'query', required, schema: { type, ...extra } });

export const QUERY_PARAMS: Record<string, JSON[]> = {
  'POST /v1/sandboxes': [
    q('wait_for_state'), q('wait_timeout_ms', 'integer'),
  ],
  'GET /v1/sandboxes': [
    q('paginated'), q('limit', 'integer'), q('offset', 'integer'), q('state'),
  ],
  'GET /v1/sandboxes/{id}/files': [q('path', 'string', true), q('offset', 'integer'), q('limit', 'integer')],
  'PUT /v1/sandboxes/{id}/files': [q('path', 'string', true), q('mode')],
  'DELETE /v1/sandboxes/{id}/files': [q('path', 'string', true), q('recurse')],
  'GET /v1/sandboxes/{id}/files/stat': [q('path', 'string', true)],
  'GET /v1/sandboxes/{id}/files/list': [q('path')],
  'POST /v1/sandboxes/{id}/files/mkdir': [q('path', 'string', true), q('mode')],
  'GET /v1/sandboxes/{id}/files/find': [q('path'), q('pattern'), q('max', 'integer')],
  'GET /v1/sandboxes/{id}/files/grep': [q('path'), q('pattern'), q('max', 'integer')],
};
