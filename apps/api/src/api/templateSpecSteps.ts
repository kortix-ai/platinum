import { z } from 'zod';

// ready_cmd and entrypoint of a template spec (from-image, from-spec,
// from-build, PATCH, and the inline `image` spec on sandbox create). They are
// stored on the template row, copied into every sandbox created from it, and
// run by the guest; they had no bound at all. The longest on prod is 914
// characters (entrypoint) and 41 (ready_cmd).
export const TEMPLATE_CMD_MAX = 16_384;
export const templateCmd = z.string().max(TEMPLATE_CMD_MAX, `at most ${TEMPLATE_CMD_MAX} characters`);

// A GLOBAL template's entrypoint (org_id NULL: made by a platform admin or the
// control plane, such as the browser recipes in browsers/image.ts, whose guest
// programs ride in it) may be longer. The templates column is text, and every
// build hands it to template-from-docker.sh as one argument (host-agent
// templates.go), which writes it into /sbin/pt-app as `exec sh -c
// "<entrypoint>"`, one argument of one exec in the guest: Linux holds one
// argument to MAX_ARG_STRLEN, 131072 bytes. A spec build also writes it as one
// Dockerfile line, `CMD ["sh", "-c", <the entrypoint as Go's JSON>]`
// (specToDockerfile), and the hosts' builder keeps a line only up to
// SPEC_LINE_MAX_BYTES. So a global entrypoint takes up to
// TEMPLATE_ENTRYPOINT_MAX_GLOBAL bytes of UTF-8 whose line is at most
// SPEC_LINE_MAX_BYTES, on every route, so the template can be built either way.
// Both are bytes, not characters: a character may take up to 4 bytes in the
// argument and the line. The browser supervisor's line is 1.03 times its length
// (mostly base64), so it has room to about 63500 characters. Tenant templates
// keep TEMPLATE_CMD_MAX (characters, at most 65536 bytes).
export const TEMPLATE_ENTRYPOINT_MAX_GLOBAL = 65_536;
/** The longest Dockerfile line the hosts' builder keeps. podman 4.9.3 (Ubuntu 24.04's, what
 *  host-install.sh installs), building as uid 1000: a CMD line of 65535 bytes is kept whole; one
 *  of 65536 bytes or more is dropped with every line after it, and the build still exits 0. */
export const SPEC_LINE_MAX_BYTES = 65_535;
/** The entrypoint's Dockerfile line as host-agent specToDockerfile writes it, in bytes. Go's
 *  json.Marshal also escapes <, > and & and U+2028/U+2029 as \uXXXX, where JSON.stringify writes
 *  them as they are; everything else they write alike (a lone surrogate counts 6 bytes here,
 *  fewer in Go, so this never undercounts). */
export function specCmdLineBytes(entrypoint: string): number {
  const json = JSON.stringify(entrypoint).replace(/[<>&\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return Buffer.byteLength(`CMD ["sh", "-c", ${json}]`, 'utf8');
}
const templateEntrypointGlobal = z.string()
  .refine((s) => Buffer.byteLength(s, 'utf8') <= TEMPLATE_ENTRYPOINT_MAX_GLOBAL,
    { message: `at most ${TEMPLATE_ENTRYPOINT_MAX_GLOBAL} bytes of UTF-8`, abort: true })
  .refine((s) => specCmdLineBytes(s) <= SPEC_LINE_MAX_BYTES,
    `at most ${SPEC_LINE_MAX_BYTES} bytes as a spec build's Dockerfile line (CMD ["sh", "-c", <the entrypoint as JSON>]); <, > and & take 6 bytes there`);
/** The entrypoint field of a route that can make or edit a global template (from-image,
 *  from-spec, from-build, PATCH). Only a platform admin can make a template global or edit one:
 *  anyone else's is templateCmd, exactly as before. An admin's is read as any string (the /v1
 *  body cap bounds it) and held to its template's bound by scopedEntrypoint once the route knows
 *  the scope, so an admin's tenant template gets the same 400 as anyone's. */
export const entrypointFor = (auth: { role: string }) => (auth.role === 'admin' ? z.string() : templateCmd);
/** An entrypoint over its template's bound: TEMPLATE_CMD_MAX for a tenant template (orgId set),
 *  TEMPLATE_ENTRYPOINT_MAX_GLOBAL and SPEC_LINE_MAX_BYTES for a global one. Throws the ZodError the
 *  route's body parse would, which the route's onError answers 400. */
export function scopedEntrypoint(orgId: string | null, entrypoint: string | null | undefined): void {
  z.object({ entrypoint: (orgId === null ? templateEntrypointGlobal : templateCmd).nullish() }).parse({ entrypoint });
}

// A template's version string. PATCH held it to 64; from-image and from-spec
// took any length (only the 8 MiB /v1 body cap bounded it). Longest on prod: 19.
export const TEMPLATE_VERSION_MAX = 64;

// capture_condition of a stateful template (register, derive, from-image,
// from-build). Stored on the row and run by the guest at every warm bake, like
// ready_cmd, so `cmd` takes the same bound; the HTTP probe path is a URL path.
// Longest on prod: 152 bytes for the whole object.
export const CAPTURE_HTTP_PATH_MAX = 2048;
export const captureCondition = z.object({
  http: z.object({
    port: z.number().int(),
    path: z.string().max(CAPTURE_HTTP_PATH_MAX, `at most ${CAPTURE_HTTP_PATH_MAX} characters`),
    timeoutSec: z.number().int().optional(),
  }).optional(),
  cmd: templateCmd.optional(),
  timeoutSec: z.number().int().optional(),
});

// capture_env of a stateful template: copied into the builder VM of every warm
// bake and inherited by every fork. Largest on prod: 197 bytes.
export const CAPTURE_ENV_MAX = Object.freeze({ keys: 256, keyChars: 256, valueChars: 16_384, totalBytes: 65_536 });
export const captureEnv = z.record(z.string(), z.string()).superRefine((env, ctx) => {
  const keys = Object.keys(env);
  if (keys.length > CAPTURE_ENV_MAX.keys) {
    ctx.addIssue({ code: 'custom', message: `at most ${CAPTURE_ENV_MAX.keys} variables (got ${keys.length})` });
    return;
  }
  for (const k of keys) {
    if (k.length > CAPTURE_ENV_MAX.keyChars) {
      ctx.addIssue({ code: 'custom', path: [k.slice(0, 64)], message: `variable name is at most ${CAPTURE_ENV_MAX.keyChars} characters` });
      return;
    }
    if (env[k]!.length > CAPTURE_ENV_MAX.valueChars) {
      ctx.addIssue({ code: 'custom', path: [k.slice(0, 64)], message: `value is at most ${CAPTURE_ENV_MAX.valueChars} characters` });
      return;
    }
  }
  const bytes = Buffer.byteLength(JSON.stringify(env), 'utf8');
  if (bytes > CAPTURE_ENV_MAX.totalBytes) {
    ctx.addIssue({ code: 'custom', message: `at most ${CAPTURE_ENV_MAX.totalBytes} bytes in all (got ${bytes})` });
  }
});

// The step list of POST /v1/templates/from-spec and of an inline `image` spec on
// sandbox create. Every step names its kind in `op`; the host renders exactly
// these (hosts/host-agent templates.go specToDockerfile). Anything else is
// refused here: the host would skip it and the build would report `ready` with
// the step silently missing.
//
// The host writes most of these values into a Containerfile line as they are
// (`WORKDIR <path>`, `USER <user>`, `ENV <key>=…`, `COPY inline-N <dst>`,
// `RUN chmod <mode> …`, the package lists), so a line break in one adds
// instructions the step list never had, a `RUN --mount=…` among them. A
// single-line run cmd is written as `RUN <cmd>`, so a leading `--` would be RUN
// flags. The host refuses both too (specLineField, containerfile_guard.go); this
// answers 400 first.
const LINE_BREAK = /[\r\n]/;
const oneLine = (s: z.ZodString) =>
  s.refine((v) => !LINE_BREAK.test(v), 'must be a single line: a line break would add lines to the Containerfile');
const runCmd = z.string().min(1).refine(
  (cmd) => cmd.includes('\n') || !cmd.trimStart().startsWith('--'),
  'a single-line cmd starting with "--" would be read as RUN flags (--mount, --network); start it with the command',
);
const packages = z.array(oneLine(z.string().min(1))).min(1);
const specStep = z.discriminatedUnion('op', [
  z.object({ op: z.literal('env'), key: oneLine(z.string().min(1)), value: z.string() }),
  z.object({ op: z.literal('workdir'), path: oneLine(z.string().min(1)) }),
  z.object({ op: z.literal('user'), user: oneLine(z.string().min(1)) }),
  z.object({ op: z.literal('run'), cmd: runCmd }),
  z.object({ op: z.literal('pip'), packages }),
  z.object({ op: z.literal('npm'), packages }),
  z.object({ op: z.literal('apt'), packages }),
  z.object({ op: z.literal('kernel_modules'), profile: z.literal('container') }),
  z.object({ op: z.literal('copy'), content_b64: z.string().min(1).base64(), dst: oneLine(z.string().min(1)), mode: oneLine(z.string()).optional() }),
]);
type SpecStep = z.infer<typeof specStep>;

const SPEC_STEP_OPS = specStep.options.map((o) => o.shape.op.value);

// A step written as {"apt": {"packages": [...]}} names its op as the only key.
// Say how to write it instead of only that `op` is missing.
function hintFor(step: unknown): string | null {
  if (!step || typeof step !== 'object' || Array.isArray(step) || 'op' in step) return null;
  const keys = Object.keys(step);
  if (keys.length !== 1 || !(SPEC_STEP_OPS as string[]).includes(keys[0]!)) return null;
  const op = keys[0]!;
  const inner = (step as Record<string, unknown>)[op];
  const fields = inner && typeof inner === 'object' && !Array.isArray(inner) ? Object.keys(inner) : [];
  const rest = fields.map((f) => `, "${f}": …`).join('');
  return `each step names its kind in "op": write {"op": "${op}"${rest}}, not {"${op}": {…}}`;
}

// Every step together, as JSON. The step count was the only bound, so 500 steps
// could each carry megabytes (a copy step's content_b64, a run's cmd) up to the
// 8 MiB body cap, all of it stored in build_spec and sent to a host. Largest
// build_spec on prod: 661,388 bytes.
export const SPEC_STEPS_MAX_BYTES = 2 * 1024 * 1024;

export const specSteps = z.array(z.unknown()).max(500).transform((steps, ctx) => {
  const bytes = Buffer.byteLength(JSON.stringify(steps), 'utf8');
  if (bytes > SPEC_STEPS_MAX_BYTES) {
    ctx.addIssue({ code: 'custom', message: `steps are at most ${SPEC_STEPS_MAX_BYTES} bytes in all (got ${bytes}); upload large files with /from-build` });
    return z.NEVER;
  }
  const out: SpecStep[] = [];
  steps.forEach((step, i) => {
    const parsed = specStep.safeParse(step);
    // Keep the step as sent, not the parsed copy: inline image specs are
    // content-hashed, and stripping a stray key would change an existing hash.
    if (parsed.success) { out.push(step as SpecStep); return; }
    const hint = hintFor(step);
    if (hint) { ctx.addIssue({ code: z.ZodIssueCode.custom, path: [i], message: hint }); return; }
    for (const issue of parsed.error.issues) ctx.addIssue({ ...issue, path: [i, ...issue.path] });
  });
  return out;
});
