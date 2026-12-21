// The Apps part of the API reference: every /v1/apps operation, what it takes and all it answers.
//
// It is apart from registry.ts on purpose. Everything there is in the committed codegen spec, and so in the SDKs and
// the public docs, and only organizations granted Apps may see it. server.ts adds this to GET /openapi.json on a
// control plane that shows Apps (publicUrl.ts onHostedFleet); nothing else may.
//
// IT CANNOT DRIFT, so a change to the routes has to be made here too:
//   a request    is the schema the route parses (api/apps.ts), converted. A new field needs only its line in FIELDS.
//   a response   is a strict schema below. Every Apps integration test runs its answers through them
//                (apps/documented.ts), so a field, a status or a code that is not here fails the test that meets it.
//   a route, an error code or a query parameter that is not here fails apps.test.ts, which reads the source.
//
// To add a field to the app: App. To a release: Deployment. To a request: FIELDS. A new route: OPERATIONS.
import { z } from 'zod';
import { ConnectionBody, CreateBody, DeployBody, ExecBody, PatchBody, RollbackBody } from '../api/apps';

type JSON = Record<string, any>;
/** Schemas with a name of their own in the document. */
const named = z.registry<{ id: string }>();
const name = <T extends z.ZodType>(id: string, schema: T): T => { named.add(schema, { id }); return schema; };

// ── what a request's fields mean. The schemas say their types and limits. ──
export const FIELDS: Record<string, string> = {
  slug: 'The app\'s name in its URL, https://<slug>.<apps domain>/: one DNS label, unique among all live apps.',
  name: 'A display name.',
  source: 'What the app is built from. Without one the app is created and waits for its first deploy.',
  'source.kind': 'image: a container image. source: an uploaded folder with a Dockerfile. git: a repository.',
  'source.image': 'A pinned reference: a tag that does not move, or a digest. `latest` and no tag are refused.',
  'source.context_s3_key': 'The upload, a .tar.gz: the context_s3_key of POST /v1/templates/from-build/presign.',
  'source.dockerfile': 'Path of the Dockerfile. In a repository without one the framework is detected.',
  'source.repo': 'The plain http(s) clone address, without a user, password, query or fragment.',
  'source.ref': 'Branch or tag. Default: the repository\'s default branch.',
  'source.subdir': 'Directory of the app in the repository.',
  'source.token': 'Access token of a private repository. Write-only: left out of an edit it is kept, null removes it.',
  'source.connection_id': 'A Git connection (POST /v1/apps/connections) to read a private repository with.',
  port: 'The port the app listens on, on 0.0.0.0. Its health check and its URL go there.',
  health_path: 'A release goes live once this path answers 2xx or 3xx.',
  health_allow_auth: 'Let the health path answer 401 or 403 too, for an app whose every path asks for a login.',
  auto_deploy: 'Deploy on a push to the source\'s branch. Default true.',
  build_env: 'Variables of the build, by name. A secret one is write-only.',
  runtime_env: 'Variables of the running app, by name. A secret one is write-only.',
  env_mode: 'What an edit of build_env or runtime_env does to variables it does not name. replace (the default) removes the plain ones and keeps the secret ones; merge keeps all. {"keep": true} leaves a variable as it is, null removes it.',
  cpu: 'vCPUs. Default: the platform\'s.', ram_mb: 'Memory in MB. Default: the platform\'s.', disk_gb: 'Disk in GB. Default: the platform\'s.',
  sleep_after_minutes: 'Minutes without a request after which the app sleeps. The next request wakes it. 0 or null: always on, the default.',
  region: 'Where the app runs. Fixed once the app is created.',
  access_mode: 'Who may open the URL. public: anyone. password: a visitor who enters it. token: a request that sends it. Applies at once, without a deploy.',
  access_secret: 'The password or the token. Write-only. A token is printable ASCII.',
  to_release: 'The release number to go back to. Default: the one that served before.',
  to_deployment_id: 'The release to go back to, by id.',
  cmd: 'The program and its arguments, not a shell line: ["sh", "-c", "ls | wc -l"] for one.',
  cwd: 'Directory to run it in.',
  env: 'Variables for this command only, over the app\'s own.',
  timeout_ms: 'It is killed after this long.',
  hostname: 'The name, such as www.example.com: no scheme, port or path.',
  token: 'A GitHub personal access token, checked with GitHub before it is stored. Write-only.',
};

// ── what comes back ──
const at = () => z.iso.datetime();
const EnvView = z.record(z.string(), z.strictObject({ secret: z.boolean(), value: z.string().optional().describe('Left out of a secret one.') }));
const Source = name('AppSource', z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('image'), image: z.string().describe('Empty while the app has no source.') }),
  z.strictObject({ kind: z.literal('source'), context_s3_key: z.string(), dockerfile: z.string().optional() }),
  z.strictObject({
    kind: z.literal('git'), repo: z.string(), ref: z.string().optional(), subdir: z.string().optional(), dockerfile: z.string().optional(), connection_id: z.string().optional(),
    has_token: z.boolean().describe('Whether an access token is stored. The token is never returned.'),
  }),
]));
const Status = z.enum(['queued', 'building', 'booting', 'checking', 'live', 'superseded', 'failed', 'cancelled']);
const State = z.enum(['created', 'deploying', 'running', 'sleeping', 'degraded', 'stopped', 'failed']);
const DeploymentRef = name('AppDeploymentRef', z.strictObject({ id: z.string(), seq: z.number().int().describe('The release number.'), status: Status }));
/** With ?wait_for_state=live: how it ended. */
const EndedRef = DeploymentRef.extend({ error: z.string().nullable() });

const Deployment = name('AppDeployment', z.strictObject({
  id: z.string(), appId: z.string(), orgId: z.string(), seq: z.number().int().describe('The release number: 1, 2, 3…'), status: Status, source: Source,
  templateId: z.string().nullable(), sandboxId: z.string().nullable().describe('The release\'s VM.'),
  createdAt: at(), createdBy: z.string().nullable(),
  env_snapshot: EnvView.describe('The variables the release runs with.'),
  trigger: z.enum(['create', 'manual', 'push', 'env', 'rollback']),
  commit: z.strictObject({ sha: z.string(), branch: z.string().nullable(), message: z.string().nullable(), author: z.string().nullable() }).nullable().describe('Of a git source.'),
  rollback_of: z.string().nullable().describe('The release this one restores.'),
  steps: z.array(z.strictObject({
    name: z.enum(['build', 'boot', 'health', 'switch']), status: z.enum(['pending', 'running', 'done', 'failed', 'skipped']), started_at: at().nullable(), finished_at: at().nullable(),
  })),
  error: z.strictObject({
    code: z.enum(['build_failed', 'boot_failed', 'health_failed', 'quota', 'cancelled', 'internal']), step: z.enum(['build', 'boot', 'health', 'switch']).nullable(), message: z.string(), hint: z.string().nullable(),
  }).nullable().describe('Why it did not go live.'),
  errorMessage: z.string().nullable(),
  started_at: at().nullable(), finished_at: at().nullable(), duration_ms: z.number().int().nullable(),
  can_rollback: z.boolean(),
}));

const App = name('App', z.strictObject({
  id: z.string(), orgId: z.string(), slug: z.string(), name: z.string().nullable(), url: z.string().describe('Empty when the control plane has no apps domain.'),
  state: State.describe('degraded: its VM is down or its health check fails. sleeping: idle, and the next request to its URL wakes it.'), health: z.enum(['healthy', 'unhealthy', 'sleeping', 'unknown']),
  source: Source, port: z.number().int(), healthPath: z.string(), health_allow_auth: z.boolean(),
  cpu: z.number().int().nullable(), ramMb: z.number().int().nullable(), diskGb: z.number().int().nullable(), region: z.string().nullable(),
  runtime_env: EnvView, build_env: EnvView, buildEnv: z.record(z.string(), z.string()).describe('The plain build variables. build_env also names the secret ones.'),
  access_mode: z.enum(['public', 'password', 'token']), has_access_secret: z.boolean(),
  auto_deploy: z.boolean().describe('Whether a push deploys now: on, and not paused.'), auto_deploy_paused_by: z.string().nullable().describe('rollback: until the next deploy by hand.'),
  currentDeploymentId: z.string().nullable().describe('The live release.'), currentSandboxId: z.string().nullable().describe('Its VM.'),
  stopped_at: at().nullable().describe('Since when its owner has it stopped.'),
  sleep_after_minutes: z.number().int().nullable().describe('null: always on.'),
  createdAt: at(), createdBy: z.string().nullable(), updatedAt: at(), deletedAt: at().nullable(),
}));
const Connection = name('AppGitConnection', z.strictObject({
  id: z.string(), provider: z.string(), kind: z.enum(['pat', 'github_app_installation']), name: z.string().nullable(), account_login: z.string().nullable(), installation_id: z.number().int().nullable(), created_at: at(),
}));
const Domain = name('AppDomain', z.strictObject({
  id: z.string(), app_id: z.string(), hostname: z.string(), status: z.enum(['pending', 'verified', 'active', 'suspended']).describe('pending: add the DNS records, then verify it. suspended: its DNS was wrong for days, or another app proved the name.'),
  verified_at: at().nullable(), created_at: at(), checked_at: at().nullable(), failing_since: at().nullable(),
  reason: z.strictObject({ code: z.enum(['txt_missing', 'dns_not_pointed', 'dns_timeout', 'claimed']), message: z.string().nullable() }).nullable().describe('Why its last check failed.'),
  dns_instructions: z.strictObject({
    txt: z.strictObject({ type: z.literal('TXT'), host: z.string(), value: z.string() }).describe('Proves the name is yours.'),
    cname: z.strictObject({ type: z.literal('CNAME'), host: z.string(), target: z.string() }).describe('Points it at the app.'),
    is_apex: z.boolean(), apex_note: z.string().nullable(),
  }).describe('The records to add.'),
}));
/** The route reads it by hand. */
const DomainBody = z.object({ hostname: z.string() });
/** What the sandbox API said of the VM: its own answer, passed on. */
const SandboxAnswer = z.looseObject({});

// ── errors: {error, code, …} ──
type Answer = { says: string; body: z.ZodType; codes?: string[]; html?: true; made?: [says: string, codes: string[], more: z.ZodRawShape, bare: boolean] };
/** An error with one of these codes, and what else it may carry. `bare`: it can also come without a code. */
const refusal = (says: string, codes: string[], more: z.ZodRawShape = {}, bare = false): Answer => {
  const code = z.enum(codes as [string, ...string[]]);
  return { made: [says, codes, more, bare], says: `${says} ${codes.map((c) => `\`${c}\``).join(', ')}`.trim(), codes, body: z.strictObject({ error: z.string(), code: bare ? code.optional() : code, ...more }) };
};
/** The same error with more codes. */
export const also = (a: Answer, codes: string[], more: z.ZodRawShape = {}, says = a.made![0]): Answer => refusal(says, [...new Set([...a.made![1], ...codes])], { ...a.made![2], ...more }, a.made![3]);
const ok = (says: string, body: z.ZodType): Answer => ({ says, body });
const s = () => z.string().optional();

const BAD_BODY = { issues: z.array(z.any()).nullable().optional().describe('Each field that is wrong, and why.'), detail: s(), hint: s() };
const BAD_SOURCE_CODES = ['bad_request', 'floating_tag_rejected', 'bad_source', 'repo_not_found', 'ref_not_found'];
const badSource = (codes: string[] = [], more: z.ZodRawShape = {}) =>
  refusal('The request cannot be used:', [...BAD_SOURCE_CODES, ...codes], { ...BAD_BODY, rejected: s().describe('The image reference.'), ...more });
const NO_APP = refusal('No such app, or the organization does not have Apps.', ['not_found'], {}, true);
const GIT_DOWN = refusal('The repository could not be asked.', ['git_unreachable']);
const VM = z.string().optional().describe('The state of the VM.');

const RATE = { bucket: s() };
/** What the API answers before any operation is reached. */
const signedIn: Record<string, Answer> = {
  401: refusal('No valid credential.', ['unauthorized']),
  403: refusal('The key may not do this:', ['insufficient_scope'], { required: s() }),
  500: refusal('A fault of the control plane.', ['internal']),
  503: refusal('Try again shortly.', ['unavailable', 'overloaded', 'auth_unavailable'], { retryable: z.boolean().optional() }),
};
const writes: Record<string, Answer> = {
  ...signedIn,
  403: refusal('The key may not do this, or the organization is suspended:', ['insufficient_scope', 'organization_suspended'], { required: s(), reason: s(), expiresAt: s() }),
  429: refusal('Too many writes.', ['rate_limited'], RATE),
};
const spends: Record<string, Answer> = {
  ...writes,
  402: refusal('A usage limit is reached:', ['usage_limit_exceeded', 'user_usage_limit_exceeded']),
  410: refusal('The organization was deleted.', ['organization_deleted']),
  413: refusal('The body is too large.', ['payload_too_large'], { max_bytes: z.number().optional() }),
};

/** What a failed look at a domain's DNS found, and the domain as it is. */
const DNS_SEEN = { details: z.strictObject({ txt_found: z.array(z.string()), cname_found: z.array(z.string()), addresses_found: z.array(z.string()) }), ...Domain.pick({ status: true, failing_since: true, dns_instructions: true }).shape };
const optional = (shape: z.ZodRawShape): z.ZodRawShape => Object.fromEntries(Object.entries(shape).map(([k, v]) => [k, (v as z.ZodType).optional()]));

// ── the operations ──
type Param = { says: string; schema: JSON };
export type AppOperation = {
  summary: string; says?: string; query?: Record<string, Param>;
  body?: z.ZodType; bodyOptional?: true; answers: Record<string, Answer>;
  /** Not called with an API key. */
  unsigned?: true;
  /** It passes on what the VM's own API refused with, whatever the status. */
  passesOn?: true;
};
const WAIT = (says: string): Record<string, Param> => ({ wait_for_state: { says, schema: { type: 'string', enum: ['live'] } } });
const HOLD = WAIT('live: answer once the release has ended, up to 20 minutes, instead of at once.');
const queued = (more: z.ZodRawShape = {}, ended: z.ZodRawShape = more): Record<string, Answer> => ({
  202: ok('The release is queued.', z.strictObject({ queued: z.literal(true), ...more, deployment: DeploymentRef })),
  200: ok('With wait_for_state=live: it went live.', EndedRef.extend({ ...ended, deployment: DeploymentRef })),
  502: { ...ok('With wait_for_state=live: it did not go live. Or the repository could not be asked: `git_unreachable`', z.union([EndedRef.extend({ ...ended, deployment: DeploymentRef }), GIT_DOWN.body])), codes: GIT_DOWN.codes },
});
/** A request that waited (for the app's turn, or its repository) while the app was changed under it. */
const MOVED = ['app_stopped', 'source_changed'];
const NO_RELEASE = refusal('There is nothing live yet.', ['no_release']);
const Started = z.strictObject({ id: z.string(), op: z.literal('start'), state: State.nullable(), sandbox: SandboxAnswer });
const Booting = z.strictObject({ id: z.string(), op: z.literal('start'), state: z.literal('deploying'), deployment: DeploymentRef });

export const OPERATIONS: Record<string, AppOperation> = {
  'POST /v1/apps': {
    summary: 'Create an app', says: 'With a source it is deployed at once.', query: HOLD, body: CreateBody,
    answers: { ...spends,
      201: ok('The app, with its first release when it has a source.', App.extend({ deployment: z.union([EndedRef, DeploymentRef]).optional() })),
      400: badSource(['region_unsupported', 'access_secret_required', 'access_secret_unused', 'access_secret_invalid']),
      404: refusal('The organization does not have Apps.', ['not_found']),
      409: refusal('Another live app has the slug, or another organization gave it up less than 30 days ago.', ['slug_taken']),
      429: refusal('The organization has as many apps as it may, or sends too many writes:', ['org_app_quota_exceeded', 'rate_limited'], { ...RATE, quota: z.number().int().optional(), used: z.number().int().optional() }),
      502: { ...ok('With wait_for_state=live: the app exists and its release did not go live. Or the repository could not be asked: `git_unreachable`', z.union([App.extend({ deployment: EndedRef }), GIT_DOWN.body])), codes: GIT_DOWN.codes } },
  },
  'GET /v1/apps': { summary: 'List apps', says: 'The newest 200.', answers: { ...signedIn, 200: ok('The apps, newest first.', z.array(App)), 404: refusal('The organization does not have Apps.', ['not_found']) } },
  'GET /v1/apps/deployments': {
    summary: 'List the releases of every app', says: 'The newest 100.',
    answers: { ...signedIn, 200: ok('The releases, newest first, each with its app.', z.array(Deployment.extend({ app: z.strictObject({ id: z.string(), slug: z.string(), name: z.string().nullable(), state: State }) }))), 404: refusal('The organization does not have Apps.', ['not_found']) },
  },
  'POST /v1/apps/connections': {
    summary: 'Store a GitHub token', says: 'Any git app of the organization can then name it as source.connection_id.', body: ConnectionBody,
    answers: { ...spends, 201: ok('The connection. Its token is never returned.', Connection), 400: refusal('GitHub does not take the token, or the request cannot be used:', ['bad_token', 'bad_request'], BAD_BODY), 404: refusal('The organization does not have Apps.', ['not_found']) },
  },
  'GET /v1/apps/connections': {
    summary: 'List Git connections',
    answers: { ...signedIn, 200: ok('The connections, and whether this control plane has a GitHub App to install.', z.strictObject({ connections: z.array(Connection), github_app: z.strictObject({ configured: z.boolean(), slug: z.string(), install_path: z.string() }) })), 404: refusal('The organization does not have Apps.', ['not_found']) },
  },
  'DELETE /v1/apps/connections/{cid}': {
    summary: 'Delete a Git connection', answers: { ...writes, 200: ok('Deleted.', z.strictObject({ id: z.string(), deleted: z.literal(true) })), 404: refusal('No such connection, or the organization does not have Apps.', ['not_found'], {}, true) },
  },
  'GET /v1/apps/connections/{cid}/repos': {
    summary: 'List the repositories a Git connection can read', says: 'The first 100.',
    answers: { ...signedIn, 200: ok('The repositories.', z.strictObject({ repos: z.array(z.strictObject({ full_name: z.string(), private: z.boolean(), default_branch: z.string(), clone_url: z.string().describe('For source.repo.') })) })),
      404: refusal('No such connection, or the organization does not have Apps.', ['not_found'], {}, true), 502: refusal('GitHub did not answer, or no longer takes the credential.', ['github_error']) },
  },
  'GET /v1/apps/github/install': {
    summary: 'Start connecting GitHub', says: 'For a signed-in person: an API key without a user cannot finish it.',
    answers: { ...signedIn, 200: ok('Where to send the browser.', z.strictObject({ url: z.string() })), 400: refusal('It cannot be started:', ['github_app_unconfigured', 'user_required']), 404: refusal('The organization does not have Apps.', ['not_found']) },
  },
  'GET /v1/apps/github/callback': {
    summary: 'Finish connecting GitHub', says: 'GitHub sends the browser here after the install. Not called by clients.', unsigned: true,
    query: Object.fromEntries(['installation_id', 'state', 'setup_action', 'code'].map((n) => [n, { says: 'Set by GitHub.', schema: { type: 'string' } }])),
    answers: Object.fromEntries([[200, 'Connected.'], [400, 'The link is not valid, or GitHub sent no authorization code.'], [403, 'The browser is not signed in as who started it, or GitHub does not give this account the installation.'], [404, 'This control plane has no GitHub App.']]
      .map(([status, says]) => [status, { says, body: z.string(), html: true } as Answer])),
  },
  'GET /v1/apps/{id}': {
    summary: 'Get an app', says: 'With its newest 50 releases.',
    answers: { ...signedIn, 200: ok('The app.', App.extend({ deployments: z.array(Deployment), git_webhook: z.strictObject({
      path: z.string(), secret: z.string().nullable().describe('null for a key that may not change apps.'), content_type: z.string(), events: z.array(z.string()) }).optional().describe('Of a git app: the webhook to add to its repository to deploy on push.') })), 404: NO_APP },
  },
  'PATCH /v1/apps/{id}': {
    summary: 'Change an app', says: 'What a release is made from is changed by a new release, queued here; the running one is never touched. A stopped app, or one that never deployed, keeps the change for its next deploy.', query: HOLD, body: PatchBody,
    answers: { ...spends,
      200: ok('The app as it is now.', App.extend({ redeploy_queued: z.boolean(), redeployed: z.literal(true).optional().describe('With wait_for_state=live.'), deployment: z.union([EndedRef, DeploymentRef]).optional() })),
      400: badSource(['env_key_not_stored', 'access_secret_required', 'access_secret_unused', 'access_secret_invalid'], { key: s().describe('The variable that has no stored value to keep.') }), 404: NO_APP, 409: refusal('The app was stopped, or given another source, while this waited:', MOVED), 502: GIT_DOWN },
  },
  'DELETE /v1/apps/{id}': { summary: 'Delete an app', says: 'Its VM, its releases and their images go with it. Other organizations cannot take its slug for 30 days.', answers: { ...writes, 200: ok('Deleted.', z.strictObject({ id: z.string(), state: z.literal('deleted') })), 404: NO_APP } },
  'POST /v1/apps/{id}/deploy': {
    summary: 'Deploy an app', says: 'Its source as it is now, or a new one. Starts a stopped app, and ends the pause of a rollback.', query: HOLD, body: DeployBody, bodyOptional: true,
    answers: { ...spends, ...queued(), 400: badSource(), 404: NO_APP, 409: refusal('The app has no source, or was changed while this waited:', ['no_source', ...MOVED]) },
  },
  'GET /v1/apps/{id}/deployments': { summary: 'List an app\'s releases', says: 'The newest 200.', answers: { ...signedIn, 200: ok('The releases, newest first.', z.array(Deployment)), 404: NO_APP } },
  'GET /v1/apps/{id}/deployments/{d}': {
    summary: 'Get a release', answers: { ...signedIn, 200: ok('The release and its whole log.', Deployment.extend({ build_logs: z.string() })), 404: refusal('No such release, or the organization does not have Apps.', ['not_found'], {}, true) },
  },
  'GET /v1/apps/{id}/deployments/{d}/logs': {
    summary: 'Read a release\'s log', says: 'The build\'s output, then the app\'s own when its health check failed. Poll with the cursor it returned until done.',
    query: { cursor: { says: 'Where the last page ended. Default 0.', schema: { type: 'integer', minimum: 0 } } },
    answers: { ...signedIn, 200: ok('What came after the cursor.', z.strictObject({ text: z.string(), cursor: z.number().int(), done: z.boolean().describe('The release has ended and this is all of it.') })), 404: refusal('No such release, or the organization does not have Apps.', ['not_found'], {}, true) },
  },
  'POST /v1/apps/{id}/deployments/{d}/cancel': {
    summary: 'Cancel a release', says: 'Until it begins to switch.',
    answers: { ...spends, 202: ok('Cancelled.', z.strictObject({ deployment: DeploymentRef })), 404: refusal('No such release, or the organization does not have Apps.', ['not_found'], {}, true), 409: refusal('It is switching or over.', ['not_cancellable'], { status: Status.optional() }) },
  },
  'POST /v1/apps/{id}/rollback': {
    summary: 'Roll an app back', says: 'The earlier release\'s code, variables and settings become the app\'s. Deploys on push pause until the next deploy by hand.', query: HOLD, body: RollbackBody, bodyOptional: true,
    answers: { ...spends, ...queued({ rolling_back_to: z.number().int() }, { rolled_back_to: z.number().int() }), 400: refusal('The request cannot be used.', ['bad_request'], BAD_BODY), 404: NO_APP, 409: refusal('There is nothing to go back to, it is already running, or the app was changed while this waited:', ['no_rollback_target', 'already_live', ...MOVED]) },
  },
  'POST /v1/apps/{id}/domains': {
    summary: 'Add a domain to an app', says: 'It serves the app once its DNS records are there and it was verified.', body: DomainBody,
    answers: { ...spends, 201: ok('The domain, with the DNS records to add.', Domain), 400: refusal('It is not a name an app can have, or the request cannot be used:', ['invalid_hostname', 'bad_request'], BAD_BODY), 404: NO_APP,
      409: refusal('The app has it already, or another app proved it:', ['domain_exists', 'domain_taken'], { id: s() }),
      429: refusal('The app has as many domains as it may, or too many writes:', ['domain_limit_exceeded', 'rate_limited'], { ...RATE, max: z.number().int().optional() }), 503: also(signedIn[503]!, ['dns_timeout']) },
  },
  'GET /v1/apps/{id}/domains': { summary: 'List an app\'s domains', answers: { ...signedIn, 200: ok('The domains, oldest first.', z.array(Domain)), 404: NO_APP } },
  'POST /v1/apps/{id}/domains/{did}/verify': {
    summary: 'Verify a domain', says: 'Looks its DNS up now. Safe to repeat: a domain that is verified is answered as it is.',
    answers: { ...spends, 200: ok('It is verified and serves the app.', Domain), 400: refusal('The name is not one an app can have any more.', ['invalid_hostname']), 404: refusal('No such app or domain, or the organization does not have Apps.', ['not_found'], {}, true), 409: refusal('Another app proved it.', ['domain_taken']),
      422: refusal('Its DNS records are not there yet:', ['txt_missing', 'dns_not_pointed'], DNS_SEEN), 503: also(signedIn[503]!, ['dns_timeout'], optional(DNS_SEEN)) },
  },
  'DELETE /v1/apps/{id}/domains/{did}': { summary: 'Remove a domain', answers: { ...writes, 200: ok('Removed.', z.strictObject({ id: z.string(), deleted: z.literal(true) })), 404: refusal('No such app or domain, or the organization does not have Apps.', ['not_found'], {}, true) } },
  'POST /v1/apps/{id}/stop': {
    summary: 'Stop an app', says: 'Nothing but start or a deploy by hand wakes it.',
    answers: { ...writes, 200: ok('Stopped.', z.strictObject({ id: z.string(), op: z.literal('stop'), state: State.nullable(), sandbox: SandboxAnswer.nullable() })), 404: NO_APP, 409: NO_RELEASE },
  },
  'POST /v1/apps/{id}/start': {
    summary: 'Start a stopped app', passesOn: true,
    answers: { ...spends, 200: ok('Its VM is starting.', Started), 202: ok('It was changed while it was stopped, or its VM is gone: a release is queued.', Booting), 404: NO_APP, 409: also(NO_RELEASE, MOVED, {}, 'There is nothing live yet, or the app was changed while this waited:') },
  },
  'POST /v1/apps/{id}/restart': {
    summary: 'Restart an app', says: 'A cold boot from its disk.', passesOn: true,
    answers: { ...spends, 200: ok('Its VM is starting.', Started), 202: ok('It is restarting, or its VM is gone and a release is queued.', z.union([Booting, z.strictObject({ id: z.string(), op: z.literal('restart'), state: State.nullable(), deployment: DeploymentRef.optional() })])), 404: NO_APP, 409: refusal('There is nothing live yet, or its owner stopped it:', ['no_release', ...MOVED]) },
  },
  'GET /v1/apps/{id}/metrics': {
    summary: 'Get an app\'s CPU and memory', query: { range: { says: '1h: a point a minute. 24h: a point a quarter of an hour.', schema: { type: 'string', enum: ['1h', '24h'], default: '1h' } } },
    answers: { ...signedIn, 200: ok('Oldest first.', z.strictObject({
      points: z.array(z.strictObject({ t: z.number().int().describe('Epoch seconds.'), cpu_pct: z.number().nullable().describe('Of its vCPUs.'), mem_mb: z.number().nullable() })), mem_limit_mb: z.number().nullable() })),
    400: refusal('No such range.', ['bad_request']), 404: NO_APP },
  },
  'GET /v1/apps/{id}/logs': {
    summary: 'Read an app\'s own output', query: { lines: { says: 'How many of the last lines.', schema: { type: 'integer', minimum: 1, maximum: 2000, default: 200 } } },
    answers: { ...signedIn, 200: ok('The last lines.', z.strictObject({ logs: z.string(), exit_code: z.number().int().optional() })), 404: NO_APP, 409: refusal('It is not running.', ['not_running'], { state: VM }), 502: refusal('Its VM did not answer.', ['guest_unreachable'], { detail: s() }) },
  },
  'POST /v1/apps/{id}/exec': {
    summary: 'Run a command in an app', says: 'In its live VM, answered when it ends. The app does not fall asleep while it runs, and one that is asleep is not woken for it. Not repeated on a failure: the command may have run.', body: ExecBody,
    answers: { ...spends, 200: ok('How it ended. Each of stdout and stderr is cut at 1 MiB.', z.strictObject({
      exit_code: z.number().int().describe('-1 when it has none.'), stdout: z.string(), stderr: z.string(), duration_ms: z.number().int(), truncated: z.boolean(),
      timed_out: z.boolean().optional(), error: s().describe('Why it did not run, or did not end.') })), 400: refusal('The request cannot be used.', ['bad_request'], BAD_BODY), 404: NO_APP,
    409: refusal('The app is not running.', ['not_running'], { state: VM }), 413: also(spends[413]!, ['output_too_large'], {}, 'The body is too large, or the command ran and printed more than one answer can carry:'), 502: refusal('Its VM did not answer. The command may have run.', ['guest_unreachable'], { detail: s() }) },
  },
  'POST /v1/apps/{id}/git-push': {
    summary: 'Deploy on push', says: 'The webhook GitHub calls, signed with the secret in the app\'s git_webhook (X-Hub-Signature-256). Not called by clients.', unsigned: true,
    answers: {
      200: ok('Deployed, or why not.', z.union([z.strictObject({ ok: z.literal(true), deploying: z.literal(true), branch: z.string(), deployment: DeploymentRef }), z.strictObject({ ok: z.literal(true), ignored: z.string() }), z.strictObject({ ok: z.literal(true), pong: z.literal(true) })])),
      401: { says: 'The signature is wrong.', body: z.strictObject({ error: z.string() }) }, 404: refusal('No such git app.', ['not_found']),
      409: refusal('The app was changed while this waited:', MOVED), 402: refusal('The organization cannot deploy:', ['usage_limit_exceeded', 'user_usage_limit_exceeded', 'insufficient_credits']), 403: refusal('The organization is suspended.', ['organization_suspended']), 410: refusal('The organization was deleted.', ['organization_deleted']),
      413: refusal('The delivery is too large.', ['payload_too_large'], { max_bytes: z.number() }), 500: signedIn[500]!, 503: signedIn[503]!,
    },
  },
};

// What the VM's API refuses with keeps its own code, and can have a status that is in the list for another reason.
const anyRefusal = z.looseObject({ error: z.string(), code: z.string().optional() });
for (const op of Object.values(OPERATIONS)) if (op.passesOn) op.answers = Object.fromEntries(Object.entries(op.answers).map(([status, a]) => [status, a.made ? { ...a, body: anyRefusal } : a]));

// ── as OpenAPI ──
/** The schema as a reader wants it: `open` drops what only makes the check strict. */
function tidy(v: any, open: boolean): any {
  if (Array.isArray(v)) return v.map((x) => tidy(x, open));
  if (v === null || typeof v !== 'object') return v;
  const out: JSON = {};
  for (const [k, x] of Object.entries(v)) {
    if (k === '$schema' || k === '$id' || (open && k === 'additionalProperties' && x === false)) continue;
    if (k === 'pattern' && v.format === 'date-time') continue;
    if ((k === 'minimum' || k === 'maximum') && Math.abs(x as number) === Number.MAX_SAFE_INTEGER) continue;
    if (k === '$ref' && typeof x === 'string') { out[k] = x.replace('#/$defs/', '#/components/schemas/'); continue; }
    // A field the route only refuses is not one to send.
    if (k === 'properties') { out[k] = Object.fromEntries(Object.entries(x as JSON).filter(([, p]) => !p.not).map(([n, p]) => [n, tidy(p, open)])); continue; }
    out[k] = tidy(x, open);
  }
  return out;
}

function convert(schema: z.ZodType, io: 'input' | 'output', components: JSON): JSON {
  // A body the route pipes into its schema (apps/env.ts NamedZ) is documented as that schema.
  const override = (ctx: any) => { const def = ctx.zodSchema._zod.def; if (def.type === 'pipe' && io === 'input') Object.assign(ctx.jsonSchema, z.toJSONSchema(def.out, { io, unrepresentable: 'any' })); };
  // Inside an object, so that a named schema comes out as a reference to itself.
  const { $defs = {}, properties } = z.toJSONSchema(z.object({ it: schema }), { io, unrepresentable: 'any', metadata: named as any, override }) as JSON;
  for (const [id, def] of Object.entries<JSON>($defs)) { const { id: _, ...rest } = def; components[id] = tidy(rest, true); }
  return tidy(properties.it, io === 'output');
}

function describe(body: JSON): JSON {
  const say = (props: JSON, prefix = '') => { for (const [k, p] of Object.entries<JSON>(props)) if (FIELDS[prefix + k]) p.description = FIELDS[prefix + k]; };
  say(body.properties ?? {});
  for (const kind of body.properties?.source?.oneOf ?? []) say(kind.properties, 'source.');
  return body;
}

/** What generateOpenApi adds for a control plane that shows Apps: the operations, and the schemas they name. */
export function appsOverlay(): { operations: Record<string, JSON>; components: JSON } {
  const components: JSON = {}, operations: Record<string, JSON> = {};
  for (const [key, op] of Object.entries(OPERATIONS)) {
    const path = [...key.matchAll(/\{(\w+)\}/g)].map((m) => ({ name: m[1], in: 'path', required: true, schema: { type: 'string' } }));
    const query = Object.entries(op.query ?? {}).map(([n, p]) => ({ name: n, in: 'query', required: false, description: p.says, schema: p.schema }));
    const responses: JSON = {};
    for (const [status, a] of Object.entries(op.answers)) responses[status] = { description: a.says, content: { [a.html ? 'text/html' : 'application/json']: { schema: a.html ? { type: 'string' } : convert(a.body, 'output', components) } } };
    if (op.passesOn) responses.default = { description: 'What the VM\'s own API refused with, passed on with its status and code, which can be one above: no capacity, a limit, a VM that is changing state.', content: { 'application/json': { schema: { type: 'object', properties: { error: { type: 'string' }, code: { type: 'string' } }, required: ['error'] } } } };
    operations[key] = {
      summary: op.summary, ...(op.says ? { description: op.says } : {}),
      ...(path.length || query.length ? { parameters: [...path, ...query] } : {}),
      ...(op.body ? { requestBody: { required: !op.bodyOptional, content: { 'application/json': { schema: describe(convert(op.body, 'input', components)) } } } } : {}),
      ...(op.unsigned ? { security: [] } : {}),
      responses,
    };
  }
  return { operations, components };
}
