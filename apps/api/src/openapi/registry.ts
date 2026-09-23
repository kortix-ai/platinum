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
      restart_required: { type: 'boolean', description: 'celld 0.3.0 loads a deployment at startup: stop/start each cell. 0.4.0 adopts the pointer in place.' },
    },
    required: ['name', 'script_name', 'version', 'cells', 'restart_required'],
  },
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
      runtime_ready: { type: ['boolean', 'null'], description: "In-VM runtime's OWN readiness, distinct from agent_ready (the agent HTTP surface being up). true=runtime ready, false=running but runtime NOT ready (see runtime_reason), null=unknown (not running, stale, or image has no runtime health endpoint)." },
      runtime_reason: { type: ['string', 'null'], description: 'Machine-readable reason the runtime is not ready (e.g. "initial_opencode_session_failed"). Set only when runtime_ready is false.' },
      cpu: { type: 'integer' },
      ramMb: { type: 'integer' },
      diskGb: { type: 'integer' },
      runtime: { type: 'string', description: 'Execution backend; one of GET /v1/runtimes. Default microvm.' },
      worker: { type: ['string', 'null'], description: "A cell's Worker: its folder under the org's storage prefix (workers/<name>). Only with a runtime that manages its own storage; null = the org root." },
      vsockCid: { type: ['integer', 'null'] },
      internalIp: { type: ['string', 'null'] },
      exposedPorts: { type: 'array', items: { type: 'integer' } },
      volume_attachments: { type: 'array', items: ref('SandboxVolumeAttachment'), description: 'Present on single-sandbox GET responses; use it to choose an explicit clone/fork volume_policy.' },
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
      volume_attachments: { type: 'array', items: ref('SandboxVolumeAttachment'), description: 'Present only when the request waited for running and a requested volume mount failed while it waited. Each entry has state `failed`; the sandbox is running without that mount.' },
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
  ApiError: {
    type: 'object',
    properties: {
      error: { type: 'string' },
      code: { type: 'string' },
    },
    required: ['error', 'code'],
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
    },
    required: ['orgId', 'role'],
  },
  Health: {
    type: 'object',
    properties: { status: { type: 'string' }, ts: { type: 'string' } },
    required: ['status', 'ts'],
  },
  VolumeAttachmentRequest: {
    type: 'object',
    description: 'A volume mounted when a sandbox is created. The earlier spelling {volume_id, mount_path, subpath, mode} is still accepted.',
    properties: {
      volume: { type: 'string', description: 'Volume id (vol_…) or name.' },
      mount_path: { type: 'string', description: 'Absolute guest path. System directories and conflicting mount paths are refused.' },
      read_only: { type: 'boolean', default: false },
      sub_path: { type: 'string', description: 'Mount only this directory of the volume. Empty means the volume root.' },
    },
    required: ['volume', 'mount_path'],
    additionalProperties: false,
  },
  VolumeAttachment: {
    type: 'object',
    properties: {
      id: { type: 'string' }, volume_id: { type: 'string' }, sandbox_id: { type: 'string' },
      host_id: { type: ['string', 'null'] }, mount_path: { type: 'string' }, subpath: { type: 'string' },
      mode: { type: 'string', enum: ['rw', 'ro'] }, driver: { type: ['string', 'null'], enum: ['local', 'object_fuse', 'juicefs', null] },
      state: { type: 'string', enum: ['pending', 'attached', 'detaching', 'detached', 'failed'] },
      error: { type: ['string', 'null'] }, attached_at: { type: ['string', 'null'] }, detached_at: { type: ['string', 'null'] },
      created_at: { type: 'string' }, updated_at: { type: 'string' },
      consistency: { $ref: '#/components/schemas/VolumeAttachmentConsistency' },
      durability: { $ref: '#/components/schemas/VolumeDurability' },
    },
    required: ['id', 'volume_id', 'sandbox_id', 'mount_path', 'subpath', 'mode', 'state', 'created_at', 'updated_at'],
  },
  VolumeAttachmentConsistency: {
    type: 'object',
    description:
      'What this mount actually guarantees. Emitted for EVERY storage implementation, because a missing answer '
      + 'was being read as a guarantee. On the shared paths two sandboxes writing one file silently lose and tear '
      + 'writes: appends are not atomic between clients, and flock/fcntl never reach the guest because the '
      + 'virtio-fs re-export does not negotiate the FUSE lock operations. The shared paths also refuse shared '
      + 'mappings (mmap(MAP_SHARED) fails with ENODEV, for reads as well as writes; MAP_PRIVATE works) and carry '
      + 'no extended attributes (setxattr/getxattr fail with ENOTSUP), so a workload that memory-maps its data '
      + 'file \u2014 most embedded databases do \u2014 belongs on a host-local volume. A host-local volume is an '
      + 'ordinary POSIX filesystem inside its one guest, and reports attachment_model=single-writer rather than a '
      + 'sharing guarantee it does not offer: exactly one live read-write attachment exists per volume.',
    properties: {
      model: { type: 'string', enum: ['close-to-open', 'whole-object-replace', 'posix'] },
      atomic_append: { type: 'boolean' },
      advisory_locks: { type: 'boolean' },
      shared_mmap: { type: 'boolean', description: 'Whether mmap(MAP_SHARED) works on this mount. False on the shared paths, where it fails with ENODEV for reads as well as writes; MAP_PRIVATE is unaffected.' },
      extended_attributes: { type: 'boolean', description: 'Whether extended attributes are carried. False on the shared paths, where setxattr/getxattr fail with ENOTSUP.' },
      shared_file_writes: { type: 'string', enum: ['unsafe', 'single-writer'] },
      attachment_model: { type: 'string', enum: ['single-writer', 'multi-writer'], description: 'Whether more than one live read-write attachment can exist at once. This reflects the organization\u2019s effective policy, not just the storage engine: a second concurrent read-write attachment is refused by default and is admitted only where an operator has granted it.' },
      safe_pattern: { type: 'string' },
    },
    required: ['model', 'atomic_append', 'advisory_locks', 'shared_mmap', 'extended_attributes', 'shared_file_writes', 'attachment_model', 'safe_pattern'],
    additionalProperties: false,
  },
  VolumeDurability: {
    type: 'object',
    description:
      'Where an acknowledged write to this volume has actually landed, and what is deliberately NOT true of it. '
      + 'Published on every volume: silence here was being read as "it is replicated somewhere". '
      + '`replicated` is the state `unavailable` — one region, one bucket, one copy — reported as a state rather '
      + 'than as 0 or by omission, because an omitted field reads as fine and a 0 reads as a counter that might move. '
      + '`buffered_writes` is `not-observable`: nothing in the API can see a sandbox\u2019s page cache, so bytes written '
      + 'but not yet closed or fsynced are never counted, never covered, and never reported as zero. '
      + '`atomic_multi_file_snapshot` is always false: no barrier, checkpoint or restore point captures every file of a '
      + 'volume at one instant, and none of them makes a database data directory on a shared volume crash-safe.',
    properties: {
      class: { type: 'string', enum: ['remote-object-store', 'single-machine-disk'] },
      acknowledged_writes: { type: 'string', enum: ['accepted-by-the-remote-object-store', 'written-to-one-machines-disk'], description: 'What is true the moment close()/fsync() returns. No write-back tier runs on this deployment, so an acknowledged write is already accepted by the durable store rather than queued on a machine.' },
      replicated: { type: 'string', enum: ['unavailable'] },
      scope: { type: 'string', enum: ['single-region-single-bucket', 'single-machine'] },
      buffered_writes: { type: 'string', enum: ['not-observable'] },
      atomic_multi_file_snapshot: { type: 'boolean', enum: [false] },
      barrier_supported: { type: 'boolean', description: 'False when there is no remote durable store to verify against; POST /v1/volumes/{id}/barriers then returns 409 volume_barrier_unsupported rather than inventing a receipt.' },
      verification: { type: 'string', enum: ['barrier', 'unavailable'] },
    },
    required: ['class', 'acknowledged_writes', 'replicated', 'scope', 'buffered_writes', 'atomic_multi_file_snapshot', 'barrier_supported', 'verification'],
    additionalProperties: false,
  },
  VolumeBarrier: {
    type: 'object',
    description:
      'A durability barrier receipt. It is NOT a flush: an acknowledged close()/fsync() on this deployment has '
      + 'already been accepted by the durable store, so there is no staging queue to drain. It is a verification '
      + 'primitive that identifies exactly what it covers \u2014 one volume, one generation, and the live read-write '
      + 'attachments frozen at the instant it was accepted \u2014 and records whether that coverage could be confirmed. '
      + 'It covers writes CLOSED OR FSYNCED BEFORE `covers.accepted_at`; it never covers bytes still in a '
      + 'sandbox\u2019s page cache, and it is never widened to cover writes other attachments made afterwards. It '
      + 'takes no lock and blocks no writer. A checkpoint or restore point receipt is a different thing and is not a '
      + 'capture of every write to the volume.',
    properties: {
      barrier_id: { type: 'string' },
      volume_id: { type: 'string' },
      generation: { type: 'integer', minimum: 1, description: 'The volume generation this receipt is bound to. A restore moves the generation and supersedes the receipt.' },
      state: { type: 'string', enum: ['pending', 'settled', 'failed', 'uncertain'], description: '`uncertain` is a first-class outcome: a check that could not be completed \u2014 including a timeout \u2014 is reported as uncertain, never as failed and never as success.' },
      covers: { type: 'object', description: 'The verbatim coverage statement, stored on the receipt so an old receipt re-reads exactly as issued. Carries accepted_at, the buffered/durable/replicated states, what is excluded, and what is not implied.' },
      attachments_at_barrier: { type: 'array', items: ref('VolumeBarrierAttachment') },
      reason: { type: ['string', 'null'], enum: ['storage_binding_unconfirmed', 'machine_unreachable', 'storage_recovery_in_progress', 'generation_advanced', 'volume_deleted', 'settle_window_elapsed', null], description: 'A stable code, never prose and never machine detail. Null once settled.' },
      created_at: { type: 'string' },
      settled_at: { type: ['string', 'null'] },
      poll_after_ms: { type: ['integer', 'null'] },
    },
    required: ['barrier_id', 'volume_id', 'generation', 'state', 'covers', 'attachments_at_barrier', 'created_at', 'settled_at'],
  },
  VolumeBarrierAttachment: {
    type: 'object',
    description: 'One covered attachment, frozen at admission. `verification` is filled in when the receipt settles and says whether the machine serving it still reports the same storage binding the control plane holds \u2014 machine-reported evidence, not an assumption from configuration.',
    properties: {
      attachment_id: { type: 'string' }, sandbox_id: { type: 'string' }, host_id: { type: ['string', 'null'] },
      mount_path: { type: 'string' }, mode: { type: 'string' }, state_at_barrier: { type: 'string' },
      verification: { type: 'string', enum: ['confirmed', 'unconfirmed'] },
      reason: { type: ['string', 'null'] },
    },
    required: ['attachment_id', 'sandbox_id', 'mount_path', 'mode', 'state_at_barrier'],
  },
  VolumeSyncStatus: {
    type: 'object',
    description:
      'Per-attachment write state and the volume\u2019s durability class. `state` is `verified` if and ONLY if a '
      + 'SETTLED barrier receipt of the volume\u2019s CURRENT generation proves it \u2014 no attachment state, machine '
      + 'health or elapsed time produces that word on its own, and a receipt taken before a restore replaced the '
      + 'volume\u2019s contents is reported as superseded (`last_settled_barrier.current: false`) rather than as proof. '
      + '`unverifiable` means this volume has no remote durable store to verify against.',
    properties: {
      volume_id: { type: 'string' }, generation: { type: 'integer', minimum: 1 },
      durability: { $ref: '#/components/schemas/VolumeDurability' },
      state: { type: 'string', enum: ['verified', 'verifying', 'unverified', 'uncertain', 'unverifiable'] },
      verified_through: { type: ['string', 'null'], description: 'The instant a current-generation receipt proved coverage through. Null whenever state is not `verified`.' },
      last_settled_barrier: { type: ['object', 'null'] },
      pending_barrier_id: { type: ['string', 'null'] },
      attachments: { type: 'array', items: ref('VolumeSyncAttachment') },
      error: { type: ['object', 'null'] },
      caveat: { type: 'string' },
    },
    required: ['volume_id', 'generation', 'durability', 'state', 'attachments'],
  },
  VolumeSyncAttachment: {
    type: 'object',
    description: 'One live read-write attachment. `writes` uses the same three words everywhere a durability state is reported, so one cannot be taken for another: buffered (not observable from here), durable (on-close when the machine confirms its binding, unconfirmed when it does not), replicated (unavailable).',
    properties: {
      attachment_id: { type: 'string' }, sandbox_id: { type: 'string' }, host_id: { type: ['string', 'null'] },
      mount_path: { type: 'string' }, mode: { type: 'string' }, state: { type: 'string' },
      writes: {
        type: 'object',
        properties: {
          buffered: { type: 'string', enum: ['not-observable'] },
          durable: { type: 'string', enum: ['on-close', 'unconfirmed'] },
          replicated: { type: 'string', enum: ['unavailable'] },
        },
        required: ['buffered', 'durable', 'replicated'],
        additionalProperties: false,
      },
      verification: { type: 'string', enum: ['confirmed', 'unconfirmed'] },
      reason: { type: ['string', 'null'] },
    },
    required: ['attachment_id', 'sandbox_id', 'mount_path', 'mode', 'state', 'writes', 'verification'],
  },
  SandboxVolumeAttachment: {
    type: 'object',
    description: 'Attachment metadata recorded on a sandbox. Volume contents are never part of a sandbox snapshot.',
    properties: {
      volume_id: { type: 'string' }, type: { type: 'string', enum: ['local', 'shared'] }, driver: { type: 'string', enum: ['local', 'object_fuse', 'juicefs'] },
      mount_path: { type: 'string' }, subpath: { type: 'string' }, mode: { type: 'string', enum: ['rw', 'ro'] },
      state: { type: 'string', enum: ['pending', 'attached', 'detaching', 'detached', 'failed'], description: 'Attachment health. `failed` here means failed in place: the mount path is still held by this attachment and its transport is not usable, so detach it before relying on the path.' },
      error: { type: 'string', nullable: true, description: 'Why the attachment failed, when state is failed. Null otherwise.' },
    },
    required: ['volume_id', 'type', 'mount_path', 'subpath', 'mode'],
    additionalProperties: false,
  },
  VolumePolicyError: {
    type: 'object',
    description: 'A clone or fork volume admission error.',
    properties: {
      error: { type: 'string' },
      code: { type: 'string', description: 'For example volume_policy_invalid, volume_reattach_unavailable, or volume_snapshot_busy.' },
      snapshot_id: { type: 'string' },
    },
    required: ['error', 'code'],
    additionalProperties: true,
  },
  SandboxCloneResult: {
    type: 'object',
    properties: {
      id: { type: 'string' }, cloned_from: { type: 'string' }, snapshot_id: { type: 'string' },
      state: { type: 'string', enum: ['resuming'] }, warning: { type: 'string' },
    },
    required: ['id', 'cloned_from', 'snapshot_id', 'state'],
  },
  SandboxForkResult: {
    type: 'object',
    properties: {
      id: { type: 'string' }, forked_from: { type: 'string' }, snapshot_id: { type: 'string' },
      state: { type: 'string', enum: ['resuming'] }, snapshot_size_bytes: { type: 'integer', minimum: 0 },
      snapshot_took_ms: { type: 'integer', minimum: 0 }, warning: { type: 'string' },
    },
    required: ['id', 'forked_from', 'snapshot_id', 'state'],
  },
  Volume: {
    type: 'object',
    properties: {
      id: { type: 'string' }, name: { type: 'string' }, type: { type: 'string', enum: ['local', 'shared'] }, driver: { type: 'string', enum: ['local', 'object_fuse', 'juicefs'] },
      kind: { type: 'string', enum: ['volume', 'local-legacy', 'shared-object-legacy'], description: 'The single customer-facing product word. Every volume created since the products were unified is `volume`, whichever storage implementation serves it. The two legacy values identify rows written earlier whose behaviour differs in ways a UI must be able to show, and are derived from the row itself — never from a storage implementation name a tenant should not have to learn.' },
      placement: {
        type: 'object',
        description: 'Whether this volume constrains where its sandbox can run. `reason` is a stable code, not display text: `single_host_backed` means the volume\u2019s bytes live on one machine, so a sandbox that mounts it is scheduled there.',
        properties: { pinned: { type: 'boolean' }, reason: { type: 'string', enum: ['single_host_backed'] } },
        required: ['pinned'],
        additionalProperties: false,
      },
      capacity: {
        type: 'object',
        description: 'Declared capacity. GiB means 2^30 bytes; `bytes` is published so no client performs that multiplication itself.',
        properties: { gib: { type: 'integer', minimum: 0 }, bytes: { type: 'integer', minimum: 0 } },
        required: ['gib', 'bytes'],
        additionalProperties: false,
      },
      consistency: { $ref: '#/components/schemas/VolumeAttachmentConsistency' },
      size_gb: { type: 'integer', minimum: 1, maximum: 8192, description: 'Declared capacity in GiB (2^30 bytes), despite the `gb` in the frozen wire name. Identical to capacity.gib; kept for compatibility and never removed.' }, state: { type: 'string' },
      host_id: { type: ['string', 'null'] }, mount_path: { type: ['string', 'null'] },
      attachment_count: { type: 'integer', minimum: 0 }, attachments: { type: 'array', items: ref('VolumeAttachment') },
      usage_bytes: { type: ['integer', 'null'], minimum: 0, description: 'Observed data-root bytes. For JuiceFS this is the reconciled logical byte count. NULL means usage has never been measured for this volume -- it is unknown, not zero.' },
      inode_quota: { type: ['integer', 'null'], minimum: 1, description: 'JuiceFS logical inode hard quota; null for Local and object-FUSE volumes.' },
      usage_inodes: { type: ['integer', 'null'], minimum: 0, description: 'Reconciled JuiceFS logical inode count. NULL means usage has never been measured for this volume.' },
      usage_drift_bytes: { type: ['integer', 'null'], description: 'Latest JuiceFS logical-byte reconciliation drift. NULL until a reading has completed.' },
      usage_drift_inodes: { type: ['integer', 'null'], description: 'Latest JuiceFS logical-inode reconciliation drift. NULL until a reading has completed.' },
      usage_reconciled_at: { type: ['string', 'null'], description: 'Timestamp of the last completed JuiceFS usage reconciliation.' },
      generation: { type: 'integer', minimum: 1, description: 'JuiceFS namespace generation. Checkpoints are valid only for their source generation.' },
      write_locked: { type: 'boolean', description: 'True while a JuiceFS checkpoint/restore or emergency safety lock blocks writers.' },
      object_count: { type: 'integer', minimum: 0 }, usage_updated_at: { type: ['string', 'null'] },
      created_at: { type: 'string' }, deleted_at: { type: ['string', 'null'] },
      deletion_started_at: { type: ['string', 'null'], description: 'Shared Volume object-reaping start time.' },
      deletion_completed_at: { type: ['string', 'null'], description: 'Set only after the complete isolated S3 namespace has been reaped.' },
      deletion_error: { type: ['string', 'null'], description: 'Sanitized last asynchronous deletion error; the reaper continues retrying.' },
    },
    required: ['id', 'name', 'type', 'size_gb', 'state'],
  },
  VolumeLimits: {
    type: 'object',
    description: 'The effective, organization-scoped capacity and inode policy, resolved by the same functions admission uses. Read this instead of hardcoding a maximum: a client constant drifts the moment an operator moves the server-side limit, and the customer then meets the ceiling as a failed request rather than a disabled control.',
    properties: {
      capacity: {
        type: 'object',
        description: 'GiB means 2^30 bytes. The byte counts are the same values, published so no client performs the multiplication itself.',
        properties: {
          default_gib: { type: 'integer', minimum: 1, description: 'What a create form should pre-fill. Advisory: never substituted for a size the caller actually sent.' },
          max_gib: { type: 'integer', minimum: 1, description: 'Largest capacity a create, or a resize that grows a volume, may ask for.' },
          unit: { type: 'string', enum: ['GiB'] },
          default_bytes: { type: 'integer', minimum: 0 },
          max_bytes: { type: 'integer', minimum: 0 },
        },
        required: ['default_gib', 'max_gib', 'unit', 'default_bytes', 'max_bytes'],
        additionalProperties: false,
      },
      inodes: {
        type: 'object',
        description: 'The inode hard quota policy. `inode_quota` is REQUIRED on every Shared Volume create and is refused above `max` with 413 `juicefs_volume_max_inodes`, so read it here instead of discovering the ceiling from a failed create. Zero in both fields means this organization may not create Shared Volumes at all.',
        properties: {
          default: { type: 'integer', minimum: 0, description: 'What a create form should pre-fill. Advisory: never substituted for an inode_quota the caller actually sent, and publishing it does not make the field optional. Clamped to `max`.' },
          max: { type: 'integer', minimum: 0, description: 'Largest inode_quota a create may ask for. The same value admission enforces.' },
          unit: { type: 'string', enum: ['inodes'] },
          required: { type: 'boolean', description: 'Whether inode_quota must be supplied on a Shared Volume create. Always true today.' },
        },
        required: ['default', 'max', 'unit', 'required'],
        additionalProperties: false,
      },
      permitted: {
        type: 'object',
        description: 'What this organization is granted. The same booleans GET /v1/volumes/availability publishes as `enabled`.',
        properties: { local: { type: 'boolean' }, shared: { type: 'boolean' }, juicefs: { type: 'boolean' } },
        required: ['local', 'shared', 'juicefs'],
        additionalProperties: false,
      },
    },
    required: ['capacity', 'inodes', 'permitted'],
    additionalProperties: false,
  },
  VolumeCapacityError: {
    type: 'object',
    description: 'A capacity refusal a caller can act on: what was asked for, what the ceiling is, and the unit both are in.',
    properties: {
      error: { type: 'string' },
      code: { type: 'string', enum: ['volume_capacity_above_max'] },
      requested_gib: { type: 'integer', minimum: 1 },
      max_gib: { type: 'integer', minimum: 1 },
      unit: { type: 'string', enum: ['GiB'] },
    },
    required: ['error', 'code', 'requested_gib', 'max_gib', 'unit'],
    additionalProperties: false,
  },
  VolumeAvailability: {
    type: 'object',
    description: 'Tenant-safe storage product readiness. enabled is the organization grant; available means the product can accept a new operation now.',
    properties: {
      local: { type: 'object', properties: { enabled: { type: 'boolean' }, available: { type: 'boolean' } }, required: ['enabled', 'available'], additionalProperties: false },
      shared: { type: 'object', properties: { enabled: { type: 'boolean' }, available: { type: 'boolean' } }, required: ['enabled', 'available'], additionalProperties: false },
      juicefs: {
        type: 'object',
        properties: {
          enabled: { type: 'boolean' }, available: { type: 'boolean' },
          snapshots_available: { type: 'boolean', description: 'Whether a volume snapshot (and a volume created from one) can be taken now.' },
        },
        required: ['enabled', 'available'], additionalProperties: false,
      },
    },
    required: ['local', 'shared', 'juicefs'],
    additionalProperties: false,
  },
  VolumeCreateResponse: {
    type: 'object',
    description: 'Volume creation result. Local auto-attach fields are present only when requested; a 207 response reports a created-but-not-attached Local Volume.',
    properties: {
      id: { type: 'string' }, name: { type: 'string' }, type: { type: 'string', enum: ['local', 'shared'] }, driver: { type: 'string', enum: ['local', 'object_fuse'] },
      size_gb: { type: 'integer' }, state: { type: 'string' }, mount_path: { type: ['string', 'null'] }, host_id: { type: ['string', 'null'] },
      attachment_id: { type: 'string' }, attached_to: { type: 'string' }, device_path: { type: 'string' },
      auto_attach: { type: 'object', additionalProperties: true },
    },
    required: ['id', 'name', 'type', 'size_gb', 'state'],
    additionalProperties: false,
  },
  VolumeDeleteResponse: {
    type: 'object',
    description: 'Deletion admission result. `deleting` means a Shared Volume tombstone was committed and object reaping is still asynchronous; `deleted` means Local host deletion completed.',
    properties: { id: { type: 'string' }, state: { type: 'string', enum: ['deleting', 'deleted'] } },
    required: ['id', 'state'],
  },
  VolumeLocalAttachResponse: {
    type: 'object',
    description: 'Local Volume attach result. The compatibility response contains the attachment id and host device path, not the Shared attachment record.',
    properties: {
      id: { type: 'string' }, attachment_id: { type: 'string' }, sandbox_id: { type: 'string' }, mount_path: { type: 'string' },
      device_path: { type: 'string' }, state: { type: 'string' },
    },
    required: ['id'],
    additionalProperties: false,
  },
  VolumeLocalDetachResponse: {
    type: 'object',
    description: 'Local Volume detach result. A completed detach returns the volume id and available state; a pending detach also includes attachment_id.',
    properties: { id: { type: 'string' }, attachment_id: { type: 'string' }, state: { type: 'string' } },
    required: ['id', 'state'],
    additionalProperties: false,
  },
  VolumeRenameResponse: {
    type: 'object',
    properties: { id: { type: 'string' }, name: { type: 'string' }, type: { type: 'string', enum: ['local', 'shared'] } },
    required: ['id', 'name', 'type'],
    additionalProperties: false,
  },
  VolumeSnapshot: {
    type: 'object',
    description: 'An explicit volume snapshot. Shared snapshots are quiesced immutable S3 generations, capped at 10,000 objects and a 16 MiB manifest by the current rollout policy. Local snapshots are verified offline reflink captures and require detachment.',
    properties: {
      id: { type: 'string' }, volume_id: { type: 'string' }, type: { type: 'string', enum: ['local', 'shared'] }, driver: { type: 'string', enum: ['local', 'object_fuse', 'juicefs'] },
      state: { type: 'string', enum: ['creating', 'ready', 'failed', 'restoring', 'restored', 'deleting', 'deleted'] },
      manifest_key: { type: ['string', 'null'] }, object_count: { type: 'integer', minimum: 0 }, size_bytes: { type: 'integer', minimum: 0 },
      logical_bytes: { type: 'integer', minimum: 0, description: 'Logical snapshot bytes. For JuiceFS this is the checkpoint logical byte count.' },
      inode_count: { type: 'integer', minimum: 0, description: 'Logical checkpoint inode count.' },
      error: { type: ['string', 'null'] }, source_generation: { type: ['integer', 'null'] }, restore_volume_id: { type: ['string', 'null'] }, retention_until: { type: ['string', 'null'] },
      created_at: { type: 'string' }, completed_at: { type: ['string', 'null'] },
    },
    required: ['id', 'volume_id', 'state'],
  },
  JuicefsVolumeOperation: {
    type: 'object',
    description: 'Durable asynchronous JuiceFS lifecycle operation. Poll its id rather than resubmitting a logical operation after a lost response.',
    properties: {
      id: { type: 'string' }, operation_id: { type: 'string' }, kind: { type: 'string', enum: ['bootstrap', 'create', 'resize', 'usage', 'checkpoint', 'snapshot_delete', 'restore', 'delete', 'attach', 'detach', 'git_workspace_create', 'git_checkpoint', 'git_restore', 'git_workspace_delete', 'git_merge', 'git_project_usage', 'git_project_delete'] },
      state: { type: 'string', enum: ['pending', 'dispatched', 'running', 'succeeded', 'failed', 'uncertain', 'cancelled'] },
      volume_id: { type: ['string', 'null'] }, target_volume_id: { type: ['string', 'null'] }, attachment_id: { type: ['string', 'null'] }, snapshot_id: { type: ['string', 'null'] },
      error: { type: ['string', 'null'] },
      manual_required: { type: 'boolean', description: 'True only when the host exhausted bounded same-operation recovery without a completion proof. The operation remains fenced and requires operator recovery; it is not a successful or rolled-back mutation.' },
      manual_resolution: { type: ['string', 'null'], enum: ['bootstrap_identity', 'attachment_transport', 'namespace_mutation', 'git_workspace', 'usage_evidence', null] },
      created_at: { type: 'string' }, completed_at: { type: ['string', 'null'] },
      poll_after_ms: { type: ['integer', 'null'], minimum: 0, description: 'Null for terminal operations and manual-required recovery; otherwise the recommended next poll delay.' },
    },
    required: ['id', 'operation_id', 'kind', 'state', 'created_at'],
    additionalProperties: false,
  },
  JuicefsVolumeCreateResponse: {
    type: 'object',
    description: 'Initial asynchronous JuiceFS create receipt. Replay may instead return JuicefsVolumeOperation directly.',
    properties: {
      id: { type: 'string' }, name: { type: 'string' }, type: { type: 'string', enum: ['shared'] }, driver: { type: 'string', enum: ['juicefs'] },
      size_gb: { type: 'integer', minimum: 1 }, inode_quota: { type: 'integer', minimum: 1 }, state: { type: 'string', enum: ['pending'] }, operation_id: { type: 'string' },
    },
    required: ['id', 'name', 'type', 'driver', 'size_gb', 'inode_quota', 'state', 'operation_id'],
    additionalProperties: false,
  },
  JuicefsCheckpointResponse: {
    type: 'object',
    description: 'Durable JuiceFS checkpoint receipt. The same nested operation shape is returned for first admission and exact idempotency replay.',
    properties: { id: { type: 'string' }, volume_id: { type: 'string' }, driver: { type: 'string', enum: ['juicefs'] }, operation: ref('JuicefsVolumeOperation') },
    required: ['id', 'volume_id', 'driver', 'operation'], additionalProperties: false,
  },
  JuicefsRestoreForkResponse: {
    type: 'object',
    description: 'Creates a new JuiceFS volume from a ready checkpoint; the source volume is never overwritten.',
    properties: { operation: ref('JuicefsVolumeOperation'), target_volume_id: { type: 'string' }, source_volume_id: { type: 'string' }, snapshot_id: { type: 'string' } },
    required: ['operation', 'target_volume_id', 'source_volume_id', 'snapshot_id'], additionalProperties: false,
  },
  JuicefsGitOperation: {
    type: 'object',
    description: 'Durable public Git workspace operation. The same id is read through GET /v1/volume-operations/{id}; no host Git path, remote, gitdir, or credential is returned.',
    properties: {
      id: { type: 'string' }, state: { type: 'string', enum: ['pending', 'dispatched', 'running', 'succeeded', 'failed', 'uncertain', 'cancelled'] },
      kind: { type: 'string', enum: ['git_workspace_create', 'git_checkpoint', 'git_restore', 'git_workspace_delete', 'git_merge', 'git_project_usage', 'git_project_delete'] },
      result: { type: ['object', 'null'], additionalProperties: true }, error: { type: ['string', 'null'] },
      manual_required: { type: 'boolean' }, manual_resolution: { type: ['string', 'null'], enum: ['bootstrap_identity', 'attachment_transport', 'namespace_mutation', 'git_workspace', 'usage_evidence', null] },
      created_at: { type: 'string' }, updated_at: { type: 'string' },
    },
    required: ['id', 'state', 'kind', 'manual_required', 'manual_resolution', 'created_at', 'updated_at'], additionalProperties: false,
  },
  JuicefsGitProject: {
    type: 'object',
    description: 'Tenant-visible Git project projection. Storage paths, remotes, and credentials remain host-only.',
    properties: {
      id: { type: 'string' }, default_branch: { type: 'string' }, default_commit: { type: ['string', 'null'] },
      quota_bytes: { type: 'integer', minimum: 1 }, inode_quota: { type: 'integer', minimum: 1 },
      logical_bytes: { type: ['integer', 'null'], minimum: 0 }, logical_inodes: { type: ['integer', 'null'], minimum: 0 }, usage_reconciled_at: { type: ['string', 'null'] },
      state: { type: 'string', enum: ['creating', 'ready', 'conflicted', 'failed', 'deleting', 'deleted'] }, created_at: { type: 'string' }, updated_at: { type: 'string' },
    }, required: ['id', 'default_branch', 'quota_bytes', 'inode_quota', 'logical_bytes', 'logical_inodes', 'usage_reconciled_at', 'state', 'created_at', 'updated_at'], additionalProperties: false,
  },
  JuicefsGitWorkspace: {
    type: 'object',
    properties: {
      id: { type: 'string' }, project_id: { type: 'string' }, volume_id: { type: 'string' }, sandbox_id: { type: 'string' }, attachment_id: { type: 'string' }, branch: { type: 'string' },
      base_commit: { type: ['string', 'null'] }, head_commit: { type: ['string', 'null'] }, head_tree: { type: ['string', 'null'] },
      state: { type: 'string', enum: ['creating', 'ready', 'checkpointing', 'restoring', 'deleting', 'retained', 'conflicted', 'failed', 'deleted'] }, generation: { type: 'integer', minimum: 1 },
      retention_until: { type: ['string', 'null'] }, last_checkpoint_at: { type: ['string', 'null'] }, created_at: { type: 'string' }, updated_at: { type: 'string' },
    }, required: ['id', 'project_id', 'volume_id', 'sandbox_id', 'attachment_id', 'branch', 'base_commit', 'head_commit', 'head_tree', 'state', 'generation', 'retention_until', 'last_checkpoint_at', 'created_at', 'updated_at'], additionalProperties: false,
  },
  JuicefsGitCheckpoint: {
    type: 'object',
    properties: { id: { type: 'string' }, branch: { type: 'string' }, commit: { type: ['string', 'null'] }, tree: { type: ['string', 'null'] }, message: { type: 'string' }, state: { type: 'string', enum: ['creating', 'ready', 'failed', 'deleted'] }, created_at: { type: 'string' }, completed_at: { type: ['string', 'null'] }, restored_at: { type: ['string', 'null'] } },
    required: ['id', 'branch', 'commit', 'tree', 'message', 'state', 'created_at', 'completed_at', 'restored_at'], additionalProperties: false,
  },
  JuicefsGitMerge: {
    type: 'object',
    properties: { id: { type: 'string' }, source_branch: { type: 'string' }, target_branch: { type: 'string' }, commit: { type: ['string', 'null'] }, tree: { type: ['string', 'null'] }, state: { type: 'string', enum: ['creating', 'ready', 'conflicted', 'failed'] }, conflict_code: { type: ['string', 'null'] }, created_at: { type: 'string' }, completed_at: { type: ['string', 'null'] } },
    required: ['id', 'source_branch', 'target_branch', 'commit', 'tree', 'state', 'conflict_code', 'created_at', 'completed_at'], additionalProperties: false,
  },
  JuicefsGitWorkspaceCreateResponse: { type: 'object', properties: { workspace_id: { type: 'string' }, operation: ref('JuicefsGitOperation') }, required: ['workspace_id', 'operation'], additionalProperties: false },
  JuicefsGitCheckpointCreateResponse: { type: 'object', properties: { checkpoint_id: { type: 'string' }, operation: ref('JuicefsGitOperation') }, required: ['checkpoint_id', 'operation'], additionalProperties: false },
  JuicefsGitRestoreResponse: { type: 'object', properties: { checkpoint_id: { type: 'string' }, operation: ref('JuicefsGitOperation') }, required: ['checkpoint_id', 'operation'], additionalProperties: false },
  JuicefsGitWorkspaceDeleteResponse: { type: 'object', properties: { operation: ref('JuicefsGitOperation') }, required: ['operation'], additionalProperties: false },
  JuicefsGitMergeResponse: { type: 'object', properties: { merge_id: { type: 'string' }, operation: ref('JuicefsGitOperation') }, required: ['merge_id', 'operation'], additionalProperties: false },
  JuicefsGitProjectUsageResponse: { type: 'object', properties: { project_id: { type: 'string' }, operation: ref('JuicefsGitOperation') }, required: ['project_id', 'operation'], additionalProperties: false },
  JuicefsGitProjectDeleteResponse: { type: 'object', properties: { project_id: { type: 'string' }, operation: ref('JuicefsGitOperation') }, required: ['project_id', 'operation'], additionalProperties: false },
  JuicefsGitRead: { type: 'object', properties: { status: { type: 'string' }, diff: { type: 'string' }, log: { type: 'string' }, branches: { type: 'string' } }, additionalProperties: false },
  VolumeUploadSession: {
    type: 'object',
    description: 'A resumable multipart upload into a JuiceFS volume. Parts are numbered from 0; part n covers bytes [n*part_size, min((n+1)*part_size, size_bytes)).',
    properties: {
      upload_id: { type: 'string' }, path: { type: 'string' }, size_bytes: { type: 'integer', minimum: 1 },
      part_size: { type: 'integer' }, part_count: { type: 'integer' },
      state: { type: 'string', enum: ['active', 'completing', 'completed', 'aborted', 'expired', 'failed'] },
      received_parts: { type: 'array', items: { type: 'integer' }, description: 'Present on create and status.' },
      received_part_count: { type: 'integer', description: 'Present in listings.' },
      received_bytes: { type: 'integer', minimum: 0 },
      host_generation: { type: 'integer' },
      created_at: { type: 'string' }, expires_at: { type: 'string' }, deadline_at: { type: 'string' },
      result: { type: 'object', properties: { sha256: { type: ['string', 'null'] }, completed_at: { type: ['string', 'null'] } } },
    },
    required: ['upload_id', 'path', 'size_bytes', 'part_size', 'part_count', 'state', 'expires_at', 'deadline_at'],
  },
  SharedVolumeFileEntry: {
    type: 'object',
    properties: {
      path: { type: 'string' }, name: { type: 'string' }, type: { type: 'string', enum: ['file', 'directory', 'symlink', 'other'] },
      size_bytes: { type: 'integer', minimum: 0 }, etag: { type: ['string', 'null'] }, last_modified: { type: ['string', 'null'] },
    },
    required: ['path', 'name', 'type'],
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
          alias: { type: 'string', description: 'Key this binding is addressed by: ^[A-Za-z_][A-Za-z0-9_-]{0,63}$. Defaults to the secret’s own name. `env_name` is accepted as the older spelling.' },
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
      header: { type: ['string', 'null'], description: 'Header the derive actually placed it in — the outcome, not the request.' },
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
    volumes: {
      type: 'array', maxItems: 32, items: ref('VolumeAttachmentRequest'),
      description: 'Volumes to mount. All mount paths must be distinct and not nested.',
    },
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
    // Attach org secrets BEFORE the sandbox boots. The egress each one needs
    // (its allowed hostnames, and the header the value lands in) is derived and
    // applied to the interface before first boot, so the box is never up with
    // the destination reachable and the credential absent. An entry that cannot
    // be resolved fails the create rather than producing a sandbox that cannot
    // spend what it was created with. Requires `secrets:use`, exactly as
    // POST /v1/secrets/bindings does.
    secrets: {
      type: 'array', maxItems: 16, items: ref('SecretAttach'),
      description: 'Org secrets this sandbox may spend. Nothing lands in the guest: no env var, no file, no placeholder. Read back with GET /v1/sandboxes/{id}/secrets.',
    },
  },
};

// ── request bodies, keyed "METHOD path" ──
export const REQUEST_BODIES: Record<string, JSON> = {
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
  'POST /v1/sandboxes': CreateRequest,
  'POST /v1/sandboxes/{id}/clone': {
    type: 'object',
    description: 'Clone the latest or selected sandbox snapshot. Its volumes are mounted again unless volumes is omit.',
    properties: {
      snapshot_id: { type: 'string' },
      volumes: { type: 'string', enum: ['reattach', 'omit'], default: 'reattach', description: 'reattach mounts the same volumes in the clone; omit starts it without them.' },
      volume_policy: { type: 'string', enum: ['omit', 'reattach', 'clone'], description: 'Earlier spelling of volumes. clone is refused with volume_policy_invalid.' },
    },
    additionalProperties: false,
  },
  'POST /v1/sandboxes/{id}/fork': {
    type: 'object',
    description: 'Snapshot a running sandbox and clone it. Its volumes are mounted again unless volumes is omit.',
    properties: {
      volumes: { type: 'string', enum: ['reattach', 'omit'], default: 'reattach', description: 'reattach mounts the same volumes in the fork; omit starts it without them.' },
      volume_policy: { type: 'string', enum: ['omit', 'reattach', 'clone'], description: 'Earlier spelling of volumes. clone is refused with volume_policy_invalid.' },
    },
    additionalProperties: false,
  },
  'POST /v1/volumes': {
    type: 'object',
    properties: {
      name: { type: 'string', minLength: 1, maxLength: 128 },
      type: { type: 'string', enum: ['local', 'shared'], default: 'local' },
      driver: { type: 'string', enum: ['local', 'object_fuse', 'juicefs'], description: 'Storage implementation. JuiceFS is a separately gated Shared Volume driver; do not infer it for legacy Shared Volumes.' },
      size_gb: { type: 'integer', minimum: 1, maximum: 8192, default: 1, description: 'Capacity in GiB (2^30 bytes) — the `gb` in this frozen wire name has always meant gibibytes. The effective maximum is server policy, identical for every storage implementation, and is readable at GET /v1/volumes/limits; exceeding it returns 413 volume_capacity_above_max. Per-implementation organization caps still apply on top.' },
      inode_quota: { type: 'integer', minimum: 1, maximum: 100000000, description: 'Required for driver=juicefs; the logical inode hard quota.' },
      mount_path: { type: 'string', description: 'Local Volume default mount path. Shared Volume paths belong to individual attachments.' },
      mount_path_policy: { type: 'string', enum: ['volume_id'], description: 'Opt-in, additive. When set to "volume_id", the server derives the Local Volume mount path as `/mnt/<id>` from the id it mints for this row, instead of using `mount_path`. Mutually exclusive with an explicit non-default `mount_path`.' },
      sandbox_id: { type: 'string', description: 'Local Volume only: pick this sandbox host and attach when it is running.' },
      host_id: { type: 'string', description: 'Local Volume only: pin the backing disk to this host.' },
    },
    description: 'Name is required for Shared Volumes. Legacy Local Volume clients may omit it and receive a deterministic immutable-id-derived name.',
    additionalProperties: false,
  },
  'PATCH /v1/volumes/{id}': {
    type: 'object', properties: { name: { type: 'string', minLength: 1, maxLength: 128 } }, required: ['name'], additionalProperties: false,
  },
  'POST /v1/volumes/{id}/resize': {
    type: 'object',
    properties: { size_gb: { type: 'integer', minimum: 1, maximum: 8192, description: 'New capacity in GiB (2^30 bytes). The capacity maximum is enforced only when GROWING: a volume already larger than the current maximum keeps working and may still be resized DOWN to any legal value.' } },
    required: ['size_gb'], additionalProperties: false,
  },
  'POST /v1/volumes/{id}/usage/reconcile': { type: 'object', properties: {}, additionalProperties: false },
  'POST /v1/volumes/{id}/snapshots': { type: 'object', properties: {}, additionalProperties: false },
  'POST /v1/volumes/{id}/attach': {
    type: 'object',
    properties: {
      sandbox_id: { type: 'string' }, mount_path: { type: 'string', default: '/mnt/data' },
      subpath: { type: 'string', default: '' }, mode: { type: 'string', enum: ['rw', 'ro'], default: 'rw' },
    },
    required: ['sandbox_id'], additionalProperties: false,
  },
  'POST /v1/volumes/{id}/detach': {
    type: 'object',
    properties: { sandbox_id: { type: 'string' }, mount_path: { type: 'string' } },
    additionalProperties: false,
  },
  'POST /v1/volumes/{id}/snapshots/{snapshotId}/restore': {
    type: 'object', properties: { name: { type: 'string', minLength: 1, maxLength: 128, description: 'Optional name for the new JuiceFS fork volume.' } }, additionalProperties: false,
  },
  'POST /v1/volumes/{id}/git/workspaces': {
    type: 'object', description: 'Creates a separately gated guest project-file export and host-owned Git workspace. No path, remote, gitdir, or credential is accepted.',
    properties: {
      project_id: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9_-]+$' }, sandbox_id: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9_-]+$' },
      branch: { type: 'string', minLength: 1, maxLength: 255, pattern: '^[A-Za-z0-9_-]+$' }, base_commit: { type: ['string', 'null'], pattern: '^[0-9a-fA-F]{40,64}$' },
      mount_path: { type: 'string', minLength: 2, maxLength: 512, default: '/mnt/workspace' },
    }, required: ['project_id', 'sandbox_id'], additionalProperties: false,
  },
  'POST /v1/git-workspaces/{id}/checkpoints': {
    type: 'object', properties: { expected_head: { type: ['string', 'null'], pattern: '^[0-9a-fA-F]{40,64}$' }, message: { type: 'string', maxLength: 512, default: '' } }, additionalProperties: false,
  },
  'POST /v1/git-workspaces/{id}/restore': {
    type: 'object', properties: { checkpoint_id: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9_-]+$' }, expected_head: { type: ['string', 'null'], pattern: '^[0-9a-fA-F]{40,64}$' } }, required: ['checkpoint_id'], additionalProperties: false,
  },
  'POST /v1/git-projects/{projectId}/usage/reconcile': { type: 'object', properties: {}, additionalProperties: false },
  'DELETE /v1/git-projects/{projectId}': { type: 'object', properties: {}, additionalProperties: false },
  'DELETE /v1/git-workspaces/{id}': {
    type: 'object', properties: { retention_days: { type: 'integer', minimum: 0, maximum: 365, default: 30 } }, additionalProperties: false,
  },
  'POST /v1/git-projects/{projectId}/merge': {
    type: 'object', properties: { source_branch: { type: 'string', minLength: 1, maxLength: 255, pattern: '^[A-Za-z0-9_-]+$' }, target_branch: { type: 'string', minLength: 1, maxLength: 255, pattern: '^[A-Za-z0-9_-]+$' }, expected_target: { type: ['string', 'null'], pattern: '^[0-9a-fA-F]{40,64}$' }, message: { type: 'string', maxLength: 512, default: '' } }, required: ['source_branch', 'target_branch'], additionalProperties: false,
  },
  'POST /v1/volumes/{id}/files/mkdir': {
    type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false,
  },
  'POST /v1/volumes/{id}/files/copy': {
    type: 'object', properties: { source_path: { type: 'string' }, destination_path: { type: 'string' } }, required: ['source_path', 'destination_path'], additionalProperties: false,
  },
  'POST /v1/volumes/{id}/files/move': {
    type: 'object', properties: { source_path: { type: 'string' }, destination_path: { type: 'string' } }, required: ['source_path', 'destination_path'], additionalProperties: false,
  },
  'POST /v1/volumes/{id}/files/presign': {
    type: 'object',
    properties: {
      path: { type: 'string' }, operation: { type: 'string', enum: ['download'], default: 'download' },
      expires_in: { type: 'integer', minimum: 60, maximum: 3600, default: 900 }, content_type: { type: 'string', maxLength: 255 },
    },
    required: ['path', 'operation'], additionalProperties: false,
  },
  // The direct file endpoint pipes request bytes into staged object storage;
  // it is not JSON and callers must stream it rather than stringify/base64 it.
  'PUT /v1/volumes/{id}/files': {
    type: 'string', format: 'binary',
    description: 'Raw file bytes. Stream this request body; do not buffer large uploads in client memory.',
  },
  'PUT /v1/volumes/{id}/files/archive': {
    type: 'string', format: 'binary',
    description: 'A tar archive (JuiceFS volumes only). Regular files and directories are extracted below `path`, each file atomically; links, devices and unsafe names are refused. Requires Content-Length.',
  },
  'POST /v1/volumes/{id}/files/uploads': {
    type: 'object',
    properties: {
      path: { type: 'string' },
      size_bytes: { type: 'integer', minimum: 1 },
      part_size: { type: 'integer', minimum: 5242880, maximum: 268435456, description: 'A multiple of 1 MiB. Defaults to 32 MiB, grown so the file fits 10000 parts. The ceiling is also bounded by the control plane request-body limit.' },
      sha256: { type: 'string', pattern: '^[0-9a-fA-F]{64}$', description: 'Whole-file SHA-256, verified on the host at complete.' },
    },
    required: ['path', 'size_bytes'], additionalProperties: false,
  },
  'PUT /v1/volumes/{id}/files/uploads/{uploadId}/parts/{partNumber}': {
    type: 'string', format: 'binary',
    description: 'Exactly the bytes of part `partNumber` (0-based): part_size bytes, the last part the remainder. Content-Length must equal that length. Re-sending a received part is answered from the record.',
  },
  'POST /v1/volumes/{id}/files/uploads/{uploadId}/complete': {
    type: 'object', properties: { sha256: { type: 'string', pattern: '^[0-9a-fA-F]{64}$' } }, additionalProperties: false,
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
      headers: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 16 },
      on_echo: { type: 'string', enum: ['block', 'redact'], default: 'block' },
    },
    required: ['name', 'value', 'allow', 'headers'],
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
};

/** Media-type exceptions to the default JSON overlay. Keeping these keyed in
 * the same live-route namespace makes generated clients honest without
 * hard-coding endpoint paths in the generator. */
export const REQUEST_MEDIA_TYPES: Record<string, string> = {
  'POST /v1/workers/{name}/versions': 'multipart/form-data',
  'PUT /v1/volumes/{id}/files': 'application/octet-stream',
  'PUT /v1/volumes/{id}/files/archive': 'application/x-tar',
  'PUT /v1/volumes/{id}/files/uploads/{uploadId}/parts/{partNumber}': 'application/octet-stream',
};

export const RESPONSE_MEDIA_TYPES: Record<string, Record<string, string>> = {
  'GET /v1/volumes/{id}/files/download': { '200': 'application/octet-stream' },
  'GET /v1/volumes/{id}/files/archive': { '200': 'application/x-tar' },
};

// ── responses: "METHOD path" -> { status -> schema } ──
export const RESPONSES: Record<string, Record<string, JSON>> = {
  'GET /v1/workers': { '200': { type: 'object', properties: { workers: { type: 'array', items: ref('Worker') } }, required: ['workers'] } },
  'GET /v1/workers/{name}': { '200': ref('Worker') },
  'POST /v1/workers/{name}/versions': { '201': ref('WorkerVersion') },
  'POST /v1/workers/{name}/activate': { '200': ref('WorkerActivation') },
  'POST /v1/sandboxes': { '201': ref('SandboxCreated') },
  'POST /v1/volumes': {
    '201': ref('VolumeCreateResponse'), '207': ref('VolumeCreateResponse'),
    '200': ref('JuicefsVolumeOperation'),
    '202': { oneOf: [ref('JuicefsVolumeCreateResponse'), ref('JuicefsVolumeOperation')] },
    '413': ref('VolumeCapacityError'),
  },
  'GET /v1/volumes/limits': { '200': ref('VolumeLimits') },
  'GET /v1/volumes': { '200': { type: 'array', items: ref('Volume') } },
  'GET /v1/volumes/availability': { '200': ref('VolumeAvailability') },
  'GET /v1/volumes/by-name': { '200': ref('Volume') },
  'GET /v1/volumes/{id}': { '200': ref('Volume') },
  'PATCH /v1/volumes/{id}': { '200': ref('VolumeRenameResponse') },
  'POST /v1/volumes/{id}/resize': {
    '200': { oneOf: [{ type: 'object', properties: { id: { type: 'string' }, size_gb: { type: 'integer' } }, required: ['id', 'size_gb'] }, ref('JuicefsVolumeOperation')] },
    '202': ref('JuicefsVolumeOperation'),
    '413': ref('VolumeCapacityError'),
  },
  'POST /v1/volumes/{id}/usage/reconcile': { '200': ref('JuicefsVolumeOperation'), '202': ref('JuicefsVolumeOperation') },
  'DELETE /v1/volumes/{id}': {
    '200': { oneOf: [ref('VolumeDeleteResponse'), ref('JuicefsVolumeOperation')] },
    '202': { oneOf: [ref('VolumeDeleteResponse'), ref('JuicefsVolumeOperation')] },
  },
  'GET /v1/volumes/{id}/attachments': { '200': { type: 'array', items: ref('VolumeAttachment') } },
  'POST /v1/volumes/{id}/attach': { '200': { oneOf: [ref('VolumeAttachment'), ref('VolumeLocalAttachResponse'), ref('JuicefsVolumeOperation')] }, '202': { oneOf: [ref('VolumeAttachment'), ref('VolumeLocalAttachResponse'), ref('JuicefsVolumeOperation')] } },
  'POST /v1/volumes/{id}/detach': { '200': { oneOf: [ref('VolumeAttachment'), ref('VolumeLocalDetachResponse'), ref('JuicefsVolumeOperation')] }, '202': { oneOf: [ref('VolumeAttachment'), ref('VolumeLocalDetachResponse'), ref('JuicefsVolumeOperation')] } },
  'POST /v1/volumes/{id}/barriers': { '200': ref('VolumeBarrier'), '201': ref('VolumeBarrier') },
  'GET /v1/volumes/{id}/barriers/{barrierId}': { '200': ref('VolumeBarrier') },
  'GET /v1/volumes/{id}/sync': { '200': ref('VolumeSyncStatus') },
  'GET /v1/volumes/{id}/snapshots': { '200': { type: 'array', items: ref('VolumeSnapshot') } },
  'POST /v1/volumes/{id}/snapshots': { '201': ref('VolumeSnapshot'), '202': { oneOf: [ref('VolumeSnapshot'), ref('JuicefsCheckpointResponse')] } },
  'POST /v1/volumes/{id}/snapshots/{snapshotId}/restore': { '200': ref('VolumeSnapshot'), '202': { oneOf: [ref('VolumeSnapshot'), ref('JuicefsRestoreForkResponse')] } },
  'DELETE /v1/volumes/{id}/snapshots/{snapshotId}': { '200': ref('VolumeSnapshot'), '202': { oneOf: [ref('VolumeSnapshot'), ref('JuicefsVolumeOperation')] } },
  'GET /v1/volume-operations/{id}': { '200': ref('JuicefsVolumeOperation') },
  'GET /v1/git-projects': { '200': { type: 'array', items: ref('JuicefsGitProject') } },
  'POST /v1/volumes/{id}/git/workspaces': { '200': ref('JuicefsGitWorkspaceCreateResponse'), '202': ref('JuicefsGitWorkspaceCreateResponse') },
  'GET /v1/git-workspaces/{id}': { '200': ref('JuicefsGitWorkspace') },
  // Git reads wait for one bounded host command. They return content only on
  // 200; a timeout/failure is retryable 503, not a fake 202 receipt without a
  // public polling token.
  'GET /v1/git-workspaces/{id}/status': { '200': ref('JuicefsGitRead'), '503': ref('ApiError') },
  'GET /v1/git-workspaces/{id}/diff': { '200': ref('JuicefsGitRead'), '503': ref('ApiError') },
  'GET /v1/git-workspaces/{id}/log': { '200': ref('JuicefsGitRead'), '503': ref('ApiError') },
  'GET /v1/git-workspaces/{id}/branches': { '200': ref('JuicefsGitRead'), '503': ref('ApiError') },
  'GET /v1/git-projects/{projectId}/workspaces': { '200': { type: 'array', items: ref('JuicefsGitWorkspace') } },
  'GET /v1/git-workspaces/{id}/checkpoints': { '200': { type: 'array', items: ref('JuicefsGitCheckpoint') } },
  'GET /v1/git-projects/{projectId}/merges': { '200': { type: 'array', items: ref('JuicefsGitMerge') } },
  'POST /v1/git-projects/{projectId}/usage/reconcile': { '200': ref('JuicefsGitProjectUsageResponse'), '202': ref('JuicefsGitProjectUsageResponse') },
  'DELETE /v1/git-projects/{projectId}': { '200': ref('JuicefsGitProjectDeleteResponse'), '202': ref('JuicefsGitProjectDeleteResponse') },
  'POST /v1/git-workspaces/{id}/checkpoints': { '200': ref('JuicefsGitCheckpointCreateResponse'), '202': ref('JuicefsGitCheckpointCreateResponse') },
  'POST /v1/git-workspaces/{id}/restore': { '200': ref('JuicefsGitRestoreResponse'), '202': ref('JuicefsGitRestoreResponse') },
  'DELETE /v1/git-workspaces/{id}': { '200': ref('JuicefsGitWorkspaceDeleteResponse'), '202': ref('JuicefsGitWorkspaceDeleteResponse') },
  'POST /v1/git-projects/{projectId}/merge': { '200': ref('JuicefsGitMergeResponse'), '202': ref('JuicefsGitMergeResponse') },
  'PUT /v1/volumes/{id}/files': {
    '201': { type: 'object', properties: { path: { type: 'string' }, size_bytes: { type: 'integer', minimum: 0 } }, required: ['path', 'size_bytes'] },
  },
  'PUT /v1/volumes/{id}/files/archive': {
    '201': { type: 'object', properties: { path: { type: 'string' }, files: { type: 'integer', minimum: 0 }, directories: { type: 'integer', minimum: 0 }, bytes: { type: 'integer', minimum: 0 } }, required: ['path', 'files', 'directories', 'bytes'] },
  },
  'GET /v1/volumes/{id}/files/archive': {
    '200': { type: 'string', format: 'binary', description: 'A tar stream of the directory (JuiceFS volumes only): regular files and directories. Symbolic links and special files are skipped; their count is in the x-pt-skipped-entries header.' },
  },
  'POST /v1/volumes/{id}/files/uploads': { '201': ref('VolumeUploadSession') },
  'GET /v1/volumes/{id}/files/uploads': {
    '200': { type: 'object', properties: { uploads: { type: 'array', items: ref('VolumeUploadSession') } }, required: ['uploads'] },
  },
  'GET /v1/volumes/{id}/files/uploads/{uploadId}': { '200': ref('VolumeUploadSession') },
  'PUT /v1/volumes/{id}/files/uploads/{uploadId}/parts/{partNumber}': {
    '200': { type: 'object', properties: {
      upload_id: { type: 'string' }, part_number: { type: 'integer' }, size_bytes: { type: 'integer' }, sha256: { type: 'string' },
      received_parts: { type: 'integer' }, received_bytes: { type: 'integer' }, expires_at: { type: 'string' },
    }, required: ['upload_id', 'part_number', 'size_bytes', 'sha256', 'received_parts', 'received_bytes', 'expires_at'] },
  },
  'POST /v1/volumes/{id}/files/uploads/{uploadId}/complete': {
    '201': { type: 'object', properties: {
      upload_id: { type: 'string' }, path: { type: 'string' }, size_bytes: { type: 'integer' }, sha256: { type: 'string' }, part_count: { type: 'integer' },
      quota_enforcement: { type: 'string', enum: ['filesystem'] },
    }, required: ['upload_id', 'path', 'size_bytes', 'part_count', 'quota_enforcement'] },
  },
  'DELETE /v1/volumes/{id}/files/uploads/{uploadId}': {
    '200': { type: 'object', properties: { upload_id: { type: 'string' }, state: { type: 'string' } }, required: ['upload_id', 'state'] },
  },
  'GET /v1/volumes/{id}/files/download': {
    '200': { type: 'string', format: 'binary', description: 'File bytes. This response is streamed and must not be buffered for large files.' },
  },
  'GET /v1/volumes/{id}/files/stat': {
    '200': { type: 'object', properties: { path: { type: 'string' }, type: { type: 'string', enum: ['file', 'directory', 'symlink', 'other'], description: 'JuiceFS volumes report symlink and other entries as they are; object storage reports only file and directory.' }, size_bytes: { type: 'integer', minimum: 0 }, etag: { type: ['string', 'null'] }, content_type: { type: ['string', 'null'] }, last_modified: { type: 'string' } }, required: ['path', 'type', 'size_bytes', 'last_modified'] },
  },
  'GET /v1/volumes/{id}/files': {
    '200': { type: 'object', properties: { path: { type: 'string' }, entries: { type: 'array', items: ref('SharedVolumeFileEntry') }, next_cursor: { type: ['string', 'null'] } }, required: ['path', 'entries', 'next_cursor'] },
  },
  'POST /v1/volumes/{id}/files/mkdir': {
    '201': { type: 'object', properties: { path: { type: 'string' }, type: { type: 'string', enum: ['directory'] } }, required: ['path', 'type'] },
  },
  'DELETE /v1/volumes/{id}/files': {
    '200': { type: 'object', properties: { path: { type: 'string' }, deleted: { type: 'integer', minimum: 0 }, recursive: { type: 'boolean' } }, required: ['path', 'deleted', 'recursive'] },
  },
  'POST /v1/volumes/{id}/files/copy': { '201': { type: 'object', additionalProperties: true } },
  'POST /v1/volumes/{id}/files/move': { '200': { type: 'object', additionalProperties: true } },
  'POST /v1/volumes/{id}/files/presign': {
    '200': { type: 'object', properties: { path: { type: 'string' }, operation: { type: 'string', enum: ['download'] }, url: { type: 'string', format: 'uri' }, expires_in: { type: 'integer' } }, required: ['path', 'operation', 'url', 'expires_in'] },
  },
  'GET /v1/sandboxes/{id}': { '200': ref('SandboxState') },
  'POST /v1/sandboxes/{id}/clone': { '201': ref('SandboxCloneResult'), '400': ref('VolumePolicyError'), '409': ref('VolumePolicyError') },
  'POST /v1/sandboxes/{id}/fork': { '201': ref('SandboxForkResult'), '400': ref('VolumePolicyError'), '409': ref('VolumePolicyError') },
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
  'POST /v1/sandboxes/{id}/processes': {
    '201': {
      type: 'object',
      properties: {
        handle: { type: 'string' }, pid: { type: 'integer' }, pty: { type: 'boolean' },
      },
      required: ['handle', 'pid'],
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
        volume_attachments: { type: 'array', items: ref('SandboxVolumeAttachment'), description: 'Present only when a volume mount failed while the request waited for running.' },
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
  'POST /v1/templates/{id}/materialize': {
    '200': ref('TemplateMaterialization'),
    '202': ref('TemplateMaterialization'),
    '404': ref('ApiError'),
    '409': ref('ApiError'),
    '502': ref('TemplateMaterialization'),
    '503': ref('TemplateMaterialization'),
  },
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
    q('paginated'), q('limit', 'integer'), q('offset', 'integer'), q('state'), q('runtime'), q('worker'),
  ],
  'GET /v1/volumes': [q('include_deleted'), q('include_deleting')],
  'GET /v1/volumes/by-name': [q('name', 'string', true)],
  'PUT /v1/volumes/{id}/files': [q('path', 'string', true)],
  'GET /v1/volumes/{id}/files/download': [q('path', 'string', true)],
  'GET /v1/volumes/{id}/files/stat': [q('path', 'string', true)],
  'GET /v1/volumes/{id}/files': [q('path'), q('cursor'), q('limit', 'integer')],
  'PUT /v1/volumes/{id}/files/archive': [q('path')],
  'GET /v1/volumes/{id}/files/archive': [q('path')],
  'GET /v1/volumes/{id}/files/uploads': [q('path'), q('state', 'string', false, { enum: ['active', 'completing', 'completed', 'aborted', 'expired', 'failed', 'all'], default: 'active' })],
  'GET /v1/volume-operations/{id}': [q('wait_ms', 'integer', false, { minimum: 0, maximum: 5000 })],
  'GET /v1/sandboxes/{id}/files': [q('path', 'string', true), q('offset', 'integer'), q('limit', 'integer')],
  'PUT /v1/sandboxes/{id}/files': [q('path', 'string', true), q('mode')],
  // Atomic whole-file replace: the guest writes a temp file and renames it over
  // the destination instead of truncating it in place — the difference a second
  // reader of a shared volume can see. Its OWN route, not a flag on the write
  // above, so a control plane that predates it 404s instead of answering with a
  // successful non-atomic write. 409 atomic_write_unsupported if the CP has the
  // route but the sandbox's guest agent predates the verb.
  'PUT /v1/sandboxes/{id}/files/atomic': [q('path', 'string', true), q('mode')],
  'DELETE /v1/sandboxes/{id}/files': [q('path', 'string', true), q('recurse')],
  'GET /v1/sandboxes/{id}/files/stat': [q('path', 'string', true)],
  'GET /v1/sandboxes/{id}/files/list': [q('path')],
  'POST /v1/sandboxes/{id}/files/mkdir': [q('path', 'string', true), q('mode')],
  'GET /v1/sandboxes/{id}/files/find': [q('path'), q('pattern'), q('max', 'integer')],
  'GET /v1/sandboxes/{id}/files/grep': [q('path'), q('pattern'), q('max', 'integer')],
  'GET /v1/sandboxes/{id}/logs': [q('source'), q('tail', 'integer')],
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
};

const h = (name: string, required = false, extra: JSON = {}): JSON =>
  ({ name, in: 'header', required, schema: { type: 'string', minLength: 1, maxLength: 128, ...extra } });

/** JuiceFS writes use an idempotency key. Retain the same key when retrying the
 * same logical operation; use a new key for a new request body. Volume routes
 * remain mixed-driver during rollout, so their header is conditional on a
 * JuiceFS resource/driver; Git routes are Development-only JuiceFS and require
 * it unconditionally. */
const juicefsIdempotencyHeader = (required: boolean) => h(
  'Idempotency-Key', required, { minLength: 8, maxLength: 255 },
);
export const HEADER_PARAMS: Record<string, JSON[]> = {
  'PUT /v1/volumes/{id}/files/uploads/{uploadId}/parts/{partNumber}': [h('x-pt-part-sha256', false, { pattern: '^[0-9a-fA-F]{64}$' })],
  'POST /v1/volumes/{id}/resize': [juicefsIdempotencyHeader(false)],
  'POST /v1/volumes/{id}/usage/reconcile': [juicefsIdempotencyHeader(false)],
  'POST /v1/volumes/{id}/snapshots/{snapshotId}/restore': [juicefsIdempotencyHeader(false)],
  'POST /v1/volumes/{id}/attach': [juicefsIdempotencyHeader(false)],
  'POST /v1/volumes/{id}/detach': [juicefsIdempotencyHeader(false)],
  'POST /v1/volumes/{id}/git/workspaces': [juicefsIdempotencyHeader(true)],
  'POST /v1/git-workspaces/{id}/checkpoints': [juicefsIdempotencyHeader(true)],
  'POST /v1/git-workspaces/{id}/restore': [juicefsIdempotencyHeader(true)],
  'DELETE /v1/git-workspaces/{id}': [juicefsIdempotencyHeader(true)],
  'POST /v1/git-projects/{projectId}/usage/reconcile': [juicefsIdempotencyHeader(true)],
  'DELETE /v1/git-projects/{projectId}': [juicefsIdempotencyHeader(true)],
  'POST /v1/git-projects/{projectId}/merge': [juicefsIdempotencyHeader(true)],
};

// ── /v1/volumes: one JuiceFS-backed volume type ──
// {id} is a volume id (vol_…) or its name. Every failure is one of ten codes.
const VOLUME_REF = '/v1/volumes/{id}';
const volumeErr = (description: string): JSON => ({ description, ...ref('VolumeError') });
Object.assign(COMPONENTS, {
  VolumeError: {
    type: 'object',
    properties: {
      error: { type: 'string' },
      code: { type: 'string', enum: ['unauthenticated', 'forbidden', 'not_found', 'invalid_argument', 'already_exists', 'in_use', 'busy', 'quota_exceeded', 'unavailable', 'internal'] },
      limit: { type: 'integer', description: 'quota_exceeded: the limit that applies.' },
      requested: { type: 'integer', description: 'quota_exceeded: what the request would have needed.' },
      path: { type: 'string', description: 'already_exists on an upload: the path that exists.' },
      incomplete: { type: 'array', items: { type: 'string' }, description: 'invalid_argument on close: files still missing parts.' },
      retryable: { type: 'boolean', description: 'unavailable: false when the feature is not enabled on this deployment or organization, so no retry will succeed (no Retry-After is sent).' },
    },
    required: ['error', 'code'],
  },
  VolumeInfo: {
    type: 'object',
    properties: {
      id: { type: 'string' }, name: { type: 'string' },
      status: { type: 'string', enum: ['creating', 'ready', 'resizing', 'deleting', 'failed'], description: 'creating, resizing and deleting are transitional. While resizing, size_gib is still the previous size.' },
      size_gib: { type: 'integer', minimum: 1 },
      used_bytes: { type: ['integer', 'null'], description: 'Bytes stored, null until the volume has been measured.' },
      created_at: { type: 'string' },
      mountable: { type: 'boolean', description: 'false for an older Local or object-storage volume: it can still be read and deleted, but not mounted.' },
    },
    required: ['id', 'name', 'status', 'size_gib', 'used_bytes', 'created_at'],
    additionalProperties: false,
  },
  VolumeMount: {
    type: 'object',
    properties: {
      volume_id: { type: 'string' }, sandbox_id: { type: 'string' }, mount_path: { type: 'string' },
      read_only: { type: 'boolean' }, sub_path: { type: 'string' },
      status: { type: 'string', enum: ['attaching', 'attached', 'detaching', 'failed'] },
    },
    required: ['volume_id', 'sandbox_id', 'mount_path', 'read_only', 'sub_path', 'status'],
    additionalProperties: false,
  },
  VolumeSnapshotInfo: {
    type: 'object',
    properties: {
      id: { type: 'string' }, name: { type: ['string', 'null'] }, volume_id: { type: 'string' },
      status: { type: 'string', enum: ['creating', 'ready', 'deleting', 'failed'] }, created_at: { type: 'string' },
    },
    required: ['id', 'name', 'volume_id', 'status', 'created_at'],
    additionalProperties: false,
  },
  VolumeFileEntry: {
    type: 'object',
    properties: {
      path: { type: 'string' }, type: { type: 'string', enum: ['file', 'directory', 'symlink', 'other'] },
      size: { type: 'integer', minimum: 0 }, mtime: { type: 'string' },
    },
    required: ['path', 'type', 'size', 'mtime'],
    additionalProperties: false,
  },
  VolumeBatchUpload: {
    type: 'object',
    properties: {
      id: { type: 'string' }, state: { type: 'string', enum: ['open', 'closing', 'closed', 'aborted', 'expired'] },
      force: { type: 'boolean' }, expires_at: { type: ['string', 'null'] },
    },
    required: ['id', 'state', 'force', 'expires_at'],
  },
});

Object.assign(REQUEST_BODIES, {
  'POST /v1/volumes': {
    type: 'object',
    properties: {
      name: { type: 'string', pattern: '^[A-Za-z0-9._-]{1,64}$', description: 'Unique per organization, case-insensitive; must not start with vol_.' },
      size_gib: { type: 'integer', minimum: 1, maximum: 8192, description: 'Defaults to the organization\'s default size. Omit with from_snapshot.' },
      from_snapshot: { type: 'string', description: 'Create the volume from this snapshot (vsnap_…), with its source\'s size.' },
      if_exists: { type: 'string', enum: ['error', 'return'], default: 'error', description: 'return: answer 200 with the existing volume of this name.' },
    },
    required: ['name'], additionalProperties: false,
  },
  [`PATCH ${VOLUME_REF}`]: {
    type: 'object',
    properties: { name: { type: 'string', pattern: '^[A-Za-z0-9._-]{1,64}$' }, size_gib: { type: 'integer', minimum: 1, maximum: 8192 } },
    additionalProperties: false,
  },
  [`POST ${VOLUME_REF}/mounts`]: {
    type: 'object',
    properties: {
      sandbox_id: { type: 'string' }, mount_path: { type: 'string', description: 'Absolute guest path.' },
      read_only: { type: 'boolean', default: false }, sub_path: { type: 'string', default: '', description: 'Mount only this directory of the volume.' },
    },
    required: ['sandbox_id', 'mount_path'], additionalProperties: false,
  },
  [`POST ${VOLUME_REF}/files/copy`]: {
    type: 'object',
    properties: {
      src_paths: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 1000 },
      dst: { type: 'string', description: 'With several sources, or an existing directory: copy into it. Otherwise the new path.' },
      recursive: { type: 'boolean', default: false },
    },
    required: ['src_paths', 'dst'], additionalProperties: false,
  },
  [`POST ${VOLUME_REF}/snapshots`]: {
    type: 'object', properties: { name: { type: 'string', pattern: '^[A-Za-z0-9._-]{1,64}$', description: 'A repeated create with the same name returns the existing snapshot.' } },
    additionalProperties: false,
  },
  [`POST ${VOLUME_REF}/uploads`]: {
    type: 'object', properties: { force: { type: 'boolean', default: false, description: 'Overwrite paths that already exist. Without it nothing is replaced.' } },
    additionalProperties: false,
  },
  [`PUT ${VOLUME_REF}/uploads/{uploadId}/entries`]: {
    type: 'string', format: 'binary',
    description: 'A tar of regular files (each at most 64 MiB) and directories. Each file lands atomically. Requires Content-Length.',
  },
  [`PUT ${VOLUME_REF}/uploads/{uploadId}/parts`]: {
    type: 'string', format: 'binary',
    description: 'Part n of the file at path: bytes [n*32 MiB, min((n+1)*32 MiB, size)). Any order, in parallel.',
  },
});

Object.assign(REQUEST_MEDIA_TYPES, {
  [`PUT ${VOLUME_REF}/uploads/{uploadId}/entries`]: 'application/x-tar',
  [`PUT ${VOLUME_REF}/uploads/{uploadId}/parts`]: 'application/octet-stream',
});

Object.assign(RESPONSE_MEDIA_TYPES, {
  [`GET ${VOLUME_REF}/files/content`]: { '200': 'application/octet-stream', '206': 'application/octet-stream' },
});

const volumeList = { type: 'object', properties: { volumes: { type: 'array', items: ref('VolumeInfo') } }, required: ['volumes'] };
Object.assign(RESPONSES, {
  'POST /v1/volumes': { '200': ref('VolumeInfo'), '201': ref('VolumeInfo'), '202': ref('VolumeInfo'), '409': volumeErr('already_exists'), '413': volumeErr('quota_exceeded'), '503': volumeErr('unavailable') },
  'GET /v1/volumes': { '200': volumeList },
  [`GET ${VOLUME_REF}`]: { '200': ref('VolumeInfo'), '404': volumeErr('not_found') },
  [`PATCH ${VOLUME_REF}`]: { '200': ref('VolumeInfo'), '202': ref('VolumeInfo'), '409': volumeErr('already_exists or busy'), '413': volumeErr('quota_exceeded') },
  [`DELETE ${VOLUME_REF}`]: { '204': { type: 'null', description: 'Deleted, with its snapshots.' }, '202': ref('VolumeInfo'), '409': volumeErr('in_use while mounted') },
  [`GET ${VOLUME_REF}/mounts`]: { '200': { type: 'object', properties: { mounts: { type: 'array', items: ref('VolumeMount') } }, required: ['mounts'] } },
  [`POST ${VOLUME_REF}/mounts`]: { '200': ref('VolumeMount'), '202': ref('VolumeMount'), '409': volumeErr('in_use or busy'), '413': volumeErr('quota_exceeded') },
  [`DELETE ${VOLUME_REF}/mounts/{sandboxId}`]: { '204': { type: 'null' }, '202': ref('VolumeMount') },
  [`GET ${VOLUME_REF}/files`]: { '200': { type: 'object', properties: { entries: { type: 'array', items: ref('VolumeFileEntry') } }, required: ['entries'] } },
  [`GET ${VOLUME_REF}/files/content`]: {
    '200': { type: 'string', format: 'binary', description: 'Streamed file bytes with a strong ETag.' },
    '206': { type: 'string', format: 'binary', description: 'The requested Range.' },
    '412': volumeErr('If-Match did not match: the file changed'),
  },
  [`DELETE ${VOLUME_REF}/files`]: { '204': { type: 'null' }, '409': volumeErr('in_use: a non-empty directory without recursive') },
  [`POST ${VOLUME_REF}/files/copy`]: { '204': { type: 'null' } },
  [`POST ${VOLUME_REF}/snapshots`]: { '200': ref('VolumeSnapshotInfo'), '201': ref('VolumeSnapshotInfo'), '202': ref('VolumeSnapshotInfo'), '413': volumeErr('quota_exceeded') },
  [`GET ${VOLUME_REF}/snapshots`]: { '200': { type: 'object', properties: { snapshots: { type: 'array', items: ref('VolumeSnapshotInfo') } }, required: ['snapshots'] } },
  [`DELETE ${VOLUME_REF}/snapshots/{snapshotId}`]: { '204': { type: 'null' }, '202': ref('VolumeSnapshotInfo') },
  [`POST ${VOLUME_REF}/uploads`]: { '201': ref('VolumeBatchUpload'), '409': volumeErr('busy'), '413': volumeErr('quota_exceeded: the volume has no free writer') },
  [`GET ${VOLUME_REF}/uploads/{uploadId}`]: {
    '200': {
      allOf: [ref('VolumeBatchUpload'), {
        type: 'object',
        properties: { files: { type: 'array', items: { type: 'object', properties: {
          path: { type: 'string' }, size: { type: 'integer' }, part_count: { type: 'integer' },
          received_parts: { type: 'array', items: { type: 'integer' } }, completed: { type: 'boolean' },
        }, required: ['path', 'size', 'part_count', 'received_parts', 'completed'] } } },
        required: ['files'],
      }],
    },
  },
  [`PUT ${VOLUME_REF}/uploads/{uploadId}/entries`]: {
    '200': { type: 'object', properties: { written: { type: 'integer' }, directories: { type: 'integer' }, bytes: { type: 'integer' } }, required: ['written', 'directories', 'bytes'] },
    '409': volumeErr('already_exists: names the path; nothing after it was written'),
  },
  [`PUT ${VOLUME_REF}/uploads/{uploadId}/parts`]: { '200': { type: 'object', properties: { sha256: { type: 'string' } }, required: ['sha256'] } },
  [`POST ${VOLUME_REF}/uploads/{uploadId}/close`]: {
    '200': { allOf: [ref('VolumeBatchUpload'), { type: 'object', properties: { completed: { type: 'array', items: { type: 'string' } } }, required: ['completed'] }] },
    '400': volumeErr('invalid_argument: incomplete lists files missing parts'),
    '409': volumeErr('already_exists: names the path'),
  },
  [`DELETE ${VOLUME_REF}/uploads/{uploadId}`]: { '204': { type: 'null' } },
});

Object.assign(QUERY_PARAMS, {
  'GET /v1/volumes': [q('name')],
  [`DELETE ${VOLUME_REF}/mounts/{sandboxId}`]: [q('mount_path')],
  [`GET ${VOLUME_REF}/files`]: [q('path'), q('recursive', 'boolean')],
  [`GET ${VOLUME_REF}/files/content`]: [q('path', 'string', true)],
  [`DELETE ${VOLUME_REF}/files`]: [q('path', 'string', true), q('recursive', 'boolean')],
  [`PUT ${VOLUME_REF}/uploads/{uploadId}/parts`]: [q('path', 'string', true), q('n', 'integer', true), q('size', 'integer', true)],
});

Object.assign(HEADER_PARAMS, {
  [`GET ${VOLUME_REF}/files/content`]: [h('Range', false, { maxLength: 256 }), h('If-Match', false, { maxLength: 256 })],
  [`PUT ${VOLUME_REF}/uploads/{uploadId}/parts`]: [h('x-pt-sha256', false, { pattern: '^[0-9a-fA-F]{64}$' })],
});
