// `pt app log-target …`: the places outside the platform that the log lines of your apps are sent to (/v1/apps/log-targets).
// Its lines are read strictly, as those of the rest of `pt app` (../flags.ts).
//
// The values of headers come from a hidden prompt or a pipe, never from the command line, as in `pt secret` (secret.ts says
// why), and so can the address, for one that has a token in it. No answer has more of them than the host and the names.
import { defineCommand } from 'citty';
import { CliError, type Ctx } from '../context';
import { paint, render, termLines, termSafe, type Column } from '../output';
import { GLOBAL_ARGS, handler, note, resourceIdSegment } from '../util';
import { readSecretValue } from './secret';

type Target = {
  id: string; format: string; host: string; header_names: string[]; app_id: string | null; status: string; since: string | null; http_status: number | null; error: string | null;
  last_sent_at: string | null; dropped_lines: number; waiting_bytes: number;
};
const PATH = '/v1/apps/log-targets', LS = 'pt app log-target ls';
const at = (t: string | null) => (t ? t.slice(0, 19).replace('T', ' ') : '-');
const size = (n: number) => (n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${Math.round(n / 1024)} KiB` : `${Math.round(n / 1024 ** 2)} MiB`);
const where = (t: Target) => (t.app_id === null ? 'all apps' : t.app_id);
/** Why a request had no answer. One that a newer server knows is shown as it is. */
const FAULTS: Record<string, string> = {
  address: 'the address is not a public one', name: 'its name was not found', timeout: 'no answer in time', certificate: 'its certificate is not valid', unreachable: 'no connection',
  key: 'the stored address cannot be read any more: give it again with --url',
};
const fault = (t: { http_status: number | null; error: string | null }) => (t.http_status !== null ? `it answered HTTP ${t.http_status}` : t.error === null ? '' : Object.hasOwn(FAULTS, t.error) ? FAULTS[t.error]! : termSafe(t.error));
const COLS: Column[] = [
  { key: 'id' },
  { key: 'host' },
  { key: 'format' },
  { key: 'headers', get: (t) => t.header_names.join(',') || '-' },
  { key: 'app', get: where },
  { key: 'status', get: (t) => (t.status === 'no_data' ? 'nothing sent yet' : t.status), color: (t) => (t.status === 'ok' ? paint.green : t.status === 'no_data' ? paint.dim : paint.red) },
  { key: 'last', header: 'last sent', get: (t) => at(t.last_sent_at) },
  { key: 'waiting', get: (t) => size(t.waiting_bytes) },
  { key: 'dropped', get: (t) => `${t.dropped_lines} lines` },
];

const ID = { id: { type: 'positional', required: true, description: `Log target id, from \`${LS}\`` } } as const;
const URL_ARG = 'https address, on port 443. `-` asks for it at a hidden prompt, or reads it from the pipe: for one that has a token in it';
const HEADER_ARG = 'Name of a header to send, e.g. authorization; repeat for more. Its value is asked for, or read from a pipe with one line for each';

/** What is wrong is not repeated: it can be the value of a header, typed after its name. */
function headerNames(given: unknown): string[] {
  const names = [given ?? []].flat() as string[];
  if (names.some((n) => !/^[!#$%&'*+.^_`|~0-9a-z-]{1,64}$/i.test(n))) {
    throw new CliError('--header takes the name of a header alone, like authorization', 'its value is asked for, or read from a pipe. Nothing was sent; a value you typed is in the history of your shell now');
  }
  if (new Set(names.map((n) => n.toLowerCase())).size < names.length) throw new CliError('--header names the same header twice');
  return names;
}
/** The address and the headers as they are sent. A pipe has one line for each that is not on the command line: the address first, then the headers in the order they are named. */
async function place(ctx: Ctx, command: string, args: { url?: string; header?: unknown }): Promise<{ url?: string; headers?: Record<string, string> }> {
  const names = headerNames(args.header), hidden = args.url === '-', asks = [...(hidden ? ['address'] : []), ...names.map((n) => `value of ${n}`)];
  let said: string[] = [];
  if (asks.length && process.stdin.isTTY) for (const what of asks) said.push(await readSecretValue(ctx, command, what));
  else if (asks.length) {
    said = (await readSecretValue(ctx, command)).split(/\r?\n/);
    if (said.length !== asks.length || said.some((v) => !v)) throw new CliError(`the pipe must hold ${asks.length === 1 ? 'one line' : `${asks.length} lines`}: the ${asks.join(', the ')}`, 'nothing was sent');
  }
  const url = hidden ? said.shift() : args.url;
  return { ...(url === undefined ? {} : { url }), ...(names.length ? { headers: Object.fromEntries(names.map((n, i) => [n, said[i]!])) } : {}) };
}
/** Also what an organization is told that has no apps. */
const notYet = () => new CliError('this server cannot send the logs of apps anywhere yet, or this organization has no apps');
const refused = (e: any): never => {
  if (e?.status === 404 && e.body?.error === 'no such route') throw notYet();
  if (e?.code === 'headers_required') throw new CliError('with a new address this target needs its headers again, so nothing was changed', `give --header for each (${LS} has their names), or --clear-headers for none`);
  if (e?.code === 'url_required') throw new CliError('the stored address cannot be read any more, so nothing was changed', 'give --url too');
  throw e;
};

const add = defineCommand({
  meta: { name: 'add', description: 'Send the log lines of your apps, or of one, to a service outside the platform. For owners and admins.' },
  args: {
    ...GLOBAL_ARGS,
    url: { type: 'string', required: true, description: URL_ARG },
    format: { type: 'string', description: 'otlp (OpenTelemetry over HTTP, the default) or jsonl (one JSON object per line)' },
    app: { type: 'string', description: 'Only the lines of this app, by its id (default: all apps, those to come too)' },
    header: { type: 'string', repeatable: true, description: HEADER_ARG },
  },
  run: handler(async (ctx, args) => {
    const format = args.format ?? 'otlp', app_id = args.app === undefined ? undefined : resourceIdSegment(args.app, 'app id');
    if (format !== 'otlp' && format !== 'jsonl') throw new CliError('--format is otlp or jsonl');
    const t: Target = await ctx.client.post(PATH, { format, app_id, ...await place(ctx, 'app log-target add --url URL --header NAME', args) }).catch(refused);
    note(ctx, paint.green('✓') + ` ${termSafe(t.id)}: the log lines of ${termSafe(where(t))} go to ${termSafe(t.host)}`);
    note(ctx, paint.dim(`  send it one line now: pt app log-target test ${termSafe(t.id)}`));
    if (ctx.output !== 'table') render(t, ctx.output);
  }),
});
const list = defineCommand({
  meta: { name: 'ls', description: 'List where log lines are sent, and how that goes.' },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => {
    const r: { log_targets: Target[] } = await ctx.client.get(PATH).catch((e) => {
      // A server that does not know log targets looks for an app of that name.
      throw e?.status === 404 && e.code !== 'telemetry_off' ? notYet() : e;
    });
    if (ctx.output !== 'table') return render(r, ctx.output);
    if (!r.log_targets.length) return note(ctx, 'log lines are not sent anywhere');
    render(r.log_targets, ctx.output, COLS);
    for (const t of r.log_targets) if (t.status === 'failing' || t.status === 'off') {
      const why = fault(t), since = `since ${at(t.since)}`;
      note(ctx, `${paint.yellow('•')} ${termSafe(t.id)}: ${t.status === 'off' ? `switched off ${since}, after it failed for days` : `fails ${since}`}${why && ` (${why})`}${t.status === 'off' ? `. Once it is right again: pt app log-target set ${termSafe(t.id)} --resume` : ''}`);
    }
  }),
});
const set = defineCommand({
  meta: { name: 'set', description: 'Change where a log target sends to, or its headers, or turn one on again that was switched off.' },
  args: {
    ...GLOBAL_ARGS, ...ID,
    url: { type: 'string', description: `New ${URL_ARG}. Its headers have to be given again` },
    header: { type: 'string', repeatable: true, description: `${HEADER_ARG}. They take the place of all it has` },
    'clear-headers': { type: 'boolean', description: 'Send no headers of your own' },
    resume: { type: 'boolean', description: 'Turn it on again after it was switched off, because it failed for days' },
  },
  run: handler(async (ctx, args) => {
    if (args['clear-headers'] && args.header) throw new CliError('--header and --clear-headers: give one');
    if (args.url === undefined && !args.header && !args['clear-headers'] && !args.resume) throw new CliError('nothing to change', 'give --url, --header, --clear-headers or --resume');
    const body = { ...await place(ctx, 'app log-target set ID --header NAME', args), ...(args['clear-headers'] ? { headers: {} } : {}), ...(args.resume ? { resume: true } : {}) };
    const t: Target = await ctx.client.patch(`${PATH}/${args.id}`, body).catch(refused);
    note(ctx, paint.green('✓') + ` ${termSafe(t.id)} sends to ${termSafe(t.host)}, ${t.header_names.length ? `with ${termSafe(t.header_names.join(', '))}` : 'with no headers of yours'}`);
    if (ctx.output !== 'table') render(t, ctx.output);
  }),
});
const rm = defineCommand({
  meta: { name: 'rm', description: 'Stop sending log lines to a log target, and forget it. Lines that still wait for it are not sent.' },
  args: { ...GLOBAL_ARGS, ...ID },
  run: handler(async (ctx, args) => {
    const r = await ctx.client.del(`${PATH}/${args.id}`).catch(refused);
    note(ctx, paint.green('✓') + ` removed ${args.id}`);
    if (ctx.output !== 'table') render(r, ctx.output);
  }),
});
const test = defineCommand({
  meta: { name: 'test', description: 'Send one line to a log target now, and say what it answered. Exits with 1 if it was not taken.' },
  args: { ...GLOBAL_ARGS, ...ID },
  run: handler(async (ctx, args) => {
    const r: { ok: boolean; http_status: number | null; error: string | null } = await ctx.client.post(`${PATH}/${args.id}/test`, {}).catch(refused);
    if (ctx.output !== 'table') render(r, ctx.output);
    const why = fault(r);
    if (!r.ok) throw new CliError(`the line was not taken${why && `: ${termLines(why)}`}`);
    note(ctx, paint.green('✓') + ` the line was taken${why && `: ${why}`}`);
  }),
});

export const appLogTarget = defineCommand({
  meta: { name: 'log-target', description: 'Send the log lines of your apps to a service of yours outside the platform.' },
  subCommands: { add, ls: list, list, set, rm, delete: rm, test },
});
