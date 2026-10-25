import { z } from 'zod';

// The step list of POST /v1/templates/from-spec and of an inline `image` spec on
// sandbox create. Every step names its kind in `op`; the host renders exactly
// these (hosts/host-agent templates.go specToDockerfile). Anything else is
// refused here: the host would skip it and the build would report `ready` with
// the step silently missing.
const packages = z.array(z.string().min(1)).min(1);
export const specStep = z.discriminatedUnion('op', [
  z.object({ op: z.literal('env'), key: z.string().min(1), value: z.string() }),
  z.object({ op: z.literal('workdir'), path: z.string().min(1) }),
  z.object({ op: z.literal('user'), user: z.string().min(1) }),
  z.object({ op: z.literal('run'), cmd: z.string().min(1) }),
  z.object({ op: z.literal('pip'), packages }),
  z.object({ op: z.literal('npm'), packages }),
  z.object({ op: z.literal('apt'), packages }),
  z.object({ op: z.literal('kernel_modules'), profile: z.literal('container') }),
  z.object({ op: z.literal('copy'), content_b64: z.string().min(1).base64(), dst: z.string().min(1), mode: z.string().optional() }),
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

export const specSteps = z.array(z.unknown()).max(500).transform((steps, ctx) => {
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
