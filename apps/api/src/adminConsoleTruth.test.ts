// The admin console must describe THIS deployment, not the union of everything
// the code can do.
//
// Two ways it lied, both found on prod 2026-09-21:
//
//  1. The Workers nav was unconditional, so a deployment with
//     flags.cell_runtime_enabled OFF still advertised Workers -- while every
//     cell create answered `runtime_not_enabled`. The UI offered a product the
//     API refuses.
//
//  2. GET /internal/admin/hosts.json read the REGIONAL hosts table with no
//     fan-out and no state filter. On the eu-west control plane that listed six
//     eu-west hosts and nothing else: us-east's node lives in its own regional
//     database and was invisible, while a host retired to 'gone' 47 days
//     earlier still rendered as a dead box. An operator could not tell they
//     were looking at part of the fleet.
//
// Source assertions on purpose: both properties are structural (which gate, which
// query shape) and live behind a route handler that needs the app and a database
// to exercise. A regression is silent in both directions -- a console that shows
// too much and one that shows too little look equally plausible.
import { test, expect, describe } from 'bun:test';
import { readFileSync } from 'node:fs';

const API = (f: string) => readFileSync(`${import.meta.dir}/${f}`, 'utf8');
const WEB = readFileSync(`${import.meta.dir}/../../web/app/dashboard/page.tsx`, 'utf8');

describe('the console reflects the deployment it is pointed at', () => {
  test('/v1/me advertises the cell runtime as an environment capability', () => {
    const auth = API('api/auth.ts');
    expect(/cellRuntimeEnabled:\s*cfgBool\(K\.CELL_RUNTIME\)/.test(auth)).toBe(true);
  });

  test('the Workers nav is gated on that capability', () => {
    expect(/cellRuntimeEnabled\s*\?\s*\[\['Workers'/.test(WEB)).toBe(true);
    // ...and is not also present unconditionally somewhere else.
    expect(/^\s*\['Workers', \[\['workers', 'Workers', 'worker'\]\]\],\s*$/m.test(WEB)).toBe(false);
  });

  test('hosts.json hides retired hosts unless asked for them', () => {
    const admin = API('api/admin.ts');
    expect(/includeGone/.test(admin)).toBe(true);
    expect(/ne\(hosts\.state, 'gone'\)/.test(admin)).toBe(true);
  });

  test('hosts.json can answer for the whole fleet, not one region', () => {
    const admin = API('api/admin.ts');
    const handler = admin.slice(admin.indexOf(".get('/hosts.json'"));
    const body = handler.slice(0, handler.indexOf("\n  .get('", 10));
    expect(/wantsAllRegions\(c\) && fanoutPossible\(\)/.test(body)).toBe(true);
    // A region that cannot be reached must be NAMED. Dropping it silently makes
    // an unreachable region look like an empty one, which is the whole failure.
    expect(/unavailable/.test(body)).toBe(true);
  });
});
