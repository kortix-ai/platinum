// For tests: every answer of an Apps route is held to what the reference says of it (openapi/apps.ts). As middleware
// in front of the routes, it makes each integration test a test of the documentation too: an answer with a field, a
// status or a code the reference does not have becomes a 500 that says so, and the rig fails.
import type { MiddlewareHandler } from 'hono';
import { OPERATIONS } from '../openapi/apps';

/** Operations that were seen to answer, by "METHOD path status". */
export const answered = new Set<string>();
export const undocumented: string[] = [];

export const documented: MiddlewareHandler = async (c, next) => {
  await next();
  const route = c.req.routePath.replace(/^\/v1\/apps(?=\/|$)/, '').replace(/^\/$/, '');
  if (/\*/.test(route)) return;   // no route took it
  const key = `${c.req.method} /v1/apps${route.replace(/:(\w+)/g, '{$1}')}`, status = c.res.status;
  const op = OPERATIONS[key], answer = op?.answers[status];
  const wrong = await (async () => {
    if (!op) return 'is not in the reference';
    if (!answer) return op.passesOn ? null : `answered ${status}, which is not in the reference`;
    if (answer.html) return c.res.headers.get('content-type')?.startsWith('text/html') || status === 404 ? null : 'is documented as HTML';
    const said = answer.body.safeParse(await c.res.clone().json());
    return said.success ? null : `answered ${status} with what the reference does not say: ${said.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ').slice(0, 600)}`;
  })();
  if (!wrong) { answered.add(`${key} ${status}`); return; }
  undocumented.push(`${key} ${wrong}`);
  console.error(`[documented] ${key} ${wrong}`);
  throw new Error(`${key} ${wrong}. Add it to openapi/apps.ts`);
};
