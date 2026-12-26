// GET /v1/deploy/plan?repo=owner/name[&ref=][&dir=]: what "Deploy to Platinum"
// starts for a public GitHub repository (deployPlan.ts). Public, before
// sign-in, so the /deploy page can show it to a visitor: it reads GitHub and
// changes nothing. An answer from memory is free; a GitHub read is limited per
// IP and per node (deployPlan.ts github()). The /deploy page asks from the web's
// servers, which Next also caches a minute per link, so only a link's first read
// shares the web's budget; a request cap here would be every visitor's at once.

import { Hono } from 'hono';
import { PlanError, readPlan } from '../deployPlan';
import { clientIp, rateAllow, rateIpKey } from '../rateLimit';

export const deployRoute = new Hono()
  .get('/plan', async (c) => {
    const ip = rateIpKey(clientIp(c.req.raw.headers)) || 'noip';
    if (!rateAllow(`deploy-plan-any:ip:${ip}`, 50, 200)) return c.json({ error: 'too many requests', code: 'rate_limited' }, 429);
    try {
      const plan = await readPlan({ repo: c.req.query('repo'), ref: c.req.query('ref'), dir: c.req.query('dir') }, ip);
      c.header('cache-control', 'public, max-age=60');
      return c.json(plan);
    } catch (e) {
      if (!(e instanceof PlanError)) throw e;
      return c.json({ error: e.message, code: e.code, ...(e.issues ? { issues: e.issues } : {}) }, e.status);
    }
  });
