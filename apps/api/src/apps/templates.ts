// Templates: programs that are ready to run as an app. One file each, apps/api/templates/<id>.toml, in the words of
// platinum.toml (packages/cli/src/commands/appConfig.ts) plus the image it runs and what a person reads of it:
//
//   name = "Shop"
//   about = "One line for the list"
//   docs = "https://example.com/docs"
//   image = "docker.io/acme/shop:1.2.3"     pinned, as every app's
//   port = 3000
//   health_path = "/healthz"
//   cpu = 1
//   ram = 512                               MB
//   sleep = 15                              idle minutes before it sleeps; 0: always on
//   access = "password"                     or "token" or "public"
//   note = "Sign in as admin"               what to do first, when there is something
//
//   [env]
//   LOG_LEVEL = "info"
//   DATABASE_URL = { ask = "The address of a Postgres database" }     whoever deploys it gives it; kept as a secret
//   SESSION_KEY = { generate = "hex32" }                              made for each app: 32 random bytes in hex; a secret
//   BASE_URL = { url = true }                                         where the app answers
//
// An app made from one is an app like any other and keeps no tie to the file.
import { randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { imageRefZ } from '../imageRef';
import { floatingImageRefusal } from '../imageTag';
import { APP_ACCESS_MODES } from './access';
import { EnvKeyZ } from './env';
import { tooSmall } from './size';

const DIR = join(import.meta.dir, '../../templates');

const ValueZ = z.union([
  z.string(), z.strictObject({ ask: z.string().min(1).max(200) }), z.strictObject({ generate: z.literal('hex32') }), z.strictObject({ url: z.literal(true) }),
], 'text in quotes, { ask = "..." }, { generate = "hex32" } or { url = true }');
const FileZ = z.strictObject({
  name: z.string().min(1).max(64),
  about: z.string().min(1).max(120),
  docs: z.url({ protocol: /^https$/ }),
  image: imageRefZ,
  port: z.number().int().min(1).max(65535),
  health_path: z.string().regex(/^\/[^\s?#]*$/, 'a path, starting with /').max(512),
  cpu: z.number().int().max(16),
  ram: z.number().int().max(32768),
  sleep: z.number().int().min(0).max(1440),
  // No default: whether strangers may use it is decided for each.
  access: z.enum(APP_ACCESS_MODES),
  note: z.string().min(1).max(300).optional(),
  env: z.record(EnvKeyZ, ValueZ).default({}),
});
export type AppTemplate = z.infer<typeof FileZ> & { id: string };

/** The files are public, so a credential in one would be everybody's. */
const NAMES_A_SECRET = /(^|_)(SECRET|PASSWORD|PASSWD|PWD|TOKEN|KEY|CREDENTIALS?)(_|$)/i;
const HAS_A_PASSWORD = /^[a-z][a-z0-9+.-]*:\/\/[^/?#\s]*:[^/?#\s]+@/i;

/** The template a file says, or an error that says what is wrong with it. */
export function parseTemplate(id: string, text: string): AppTemplate {
  const wrong = (why: string) => new Error(`template ${id}: ${why}`);
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(id) || id.length > 40) throw wrong('the name of its file is lowercase words with a hyphen between them, at most 40 characters');
  let raw: unknown;
  try { raw = Bun.TOML.parse(text); } catch (e) { throw wrong(`not valid TOML: ${(e as Error).message}`); }
  const read = FileZ.safeParse(raw);
  if (!read.success) throw wrong(read.error.issues.map((i) => `${i.path.join('.') || 'the file'}: ${i.message}`).join('; '));
  const t = read.data;
  const refused = floatingImageRefusal(t.image) ?? tooSmall({ cpu: t.cpu, ram_mb: t.ram });
  if (refused) throw wrong(refused.error);
  for (const [key, v] of Object.entries(t.env)) {
    if (typeof v === 'string' && (NAMES_A_SECRET.test(key) || HAS_A_PASSWORD.test(v))) throw wrong(`env.${key}: a secret is never in the file`);
  }
  return { id, ...t };
}

let all: AppTemplate[] | null = null;
/** Every template, by id. They come with the release, so they are read once. */
export const appTemplates = (): AppTemplate[] =>
  all ??= readdirSync(DIR).filter((f) => f.endsWith('.toml')).sort().map((f) => parseTemplate(f.slice(0, -'.toml'.length), readFileSync(join(DIR, f), 'utf8')));

/** What has to be given with a deploy. */
const asks = (t: AppTemplate) => Object.entries(t.env).flatMap(([key, v]) => (typeof v === 'object' && 'ask' in v ? [{ key, ask: v.ask }] : []));

/** A template as the API shows it, in the API's words. */
export const templateView = (t: AppTemplate) => ({
  id: t.id, name: t.name, about: t.about, docs: t.docs, image: t.image, port: t.port, health_path: t.health_path,
  cpu: t.cpu, ram_mb: t.ram, sleep_after_minutes: t.sleep, access_mode: t.access,
  asks: asks(t), note: t.note ?? null,
});

/** The refusal of answers that are not exactly what the template asks for, or null. No message repeats a value. */
export function answersRefusal(t: AppTemplate, given: Record<string, string>) {
  const asked = asks(t);
  const missing = asked.filter((a) => !given[a.key]?.trim());
  if (missing.length) return { error: `${t.name} needs ${missing.map((a) => `${a.key} (${a.ask})`).join(', ')} in env`, code: 'template_needs_env', missing };
  const other = Object.keys(given).filter((k) => !asked.some((a) => a.key === k));
  if (other.length) return { error: `${t.name} does not ask for ${other.join(', ')}; set other variables on the app once it is there`, code: 'template_env_unknown', unknown: other };
  return null;
}

const hex32 = () => randomBytes(32).toString('hex');

/**
 * The template as the body of a create (api/apps.ts), and what was made up for this app: it is kept encrypted and never
 * shown again, so whoever asked is told now. An app that is not public gets a secret of its own unless one was given.
 */
export function fillIn(t: AppTemplate, given: Record<string, string>, url: string, accessSecret?: string) {
  const made: Record<string, string> = {};
  const runtime_env: Record<string, { value: string; secret?: boolean }> = Object.fromEntries(Object.entries(t.env).map(([key, v]) => {
    if (typeof v === 'string') return [key, { value: v }];
    if ('url' in v) return [key, { value: url }];
    return [key, { value: 'ask' in v ? given[key]! : (made[key] = hex32()), secret: true }];
  }));
  const access_secret = accessSecret ?? (t.access === 'public' ? undefined : hex32());
  return {
    settings: {
      source: { kind: 'image', image: t.image }, port: t.port, health_path: t.health_path, cpu: t.cpu, ram_mb: t.ram,
      sleep_after_minutes: t.sleep, access_mode: t.access, access_secret, runtime_env,
    },
    generated: { env: made, ...(access_secret && !accessSecret ? { access_secret } : {}) },
  };
}
