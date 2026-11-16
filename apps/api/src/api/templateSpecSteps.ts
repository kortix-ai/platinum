import { z } from 'zod';

// ready_cmd and entrypoint of a template spec (from-image, from-spec,
// from-build, PATCH, and the inline `image` spec on sandbox create). They are
// stored on the template row, copied into every sandbox created from it, and
// run by the guest; they had no bound at all. The longest on prod is 914
// characters (entrypoint) and 41 (ready_cmd).
export const TEMPLATE_CMD_MAX = 16_384;
export const templateCmd = z.string().max(TEMPLATE_CMD_MAX, `at most ${TEMPLATE_CMD_MAX} characters`);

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
export const specStep = z.discriminatedUnion('op', [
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
export type SpecStep = z.infer<typeof specStep>;

export const SPEC_STEP_OPS = specStep.options.map((o) => o.shape.op.value);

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
