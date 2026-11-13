// platinum.dev/cm/<id>: the QR printed on a mailed card (one id per card).
//
// The page (app/cm/[id]) records the scan and names what the card offered. It never
// opens the mail app on its own: "Start on your own" goes to the dashboard, and the
// drafted email is only a link the reader can click ("Or reply to us"). The QR holds
// only this short URL, so it prints as a version-3 code (29 modules) instead of the
// version 8-9 (49-53 modules) a whole mailto needs, and a scan is countable per
// card (a Vercel Web Analytics page view on /cm/<id> plus a named "qr_scan" event
// carrying the id).
//
// No personal data here: the label and subject name the company, the offer is the
// card's offer in one line, the body is the drafted reply line, with no recipient
// name, email or address.

// headline: the card's own front headline, so the page reads as the card opening (absent for ids with no card yet).
export type CmLink = { label: string; headline?: string; offer: string; subject: string; body: string };

// "Book a call": the owner's booking page, https only, tagged with the card id so a booking is attributable.
// CM_BOOKING comes from abm/mail/copy.md (cmlinks.py); the CM_BOOKING_URL env var overrides it. Empty: the page
// offers the email alone, and nothing reads "or".
export function cmBookingUrl(id: string, raw: string | undefined = process.env.CM_BOOKING_URL || CM_BOOKING): string | null {
  if (!raw || !/^https:\/\//.test(raw)) return null;
  try {
    const u = new URL(raw);
    u.searchParams.set('utm_source', 'card');
    u.searchParams.set('utm_content', `cm_${id}`);
    return u.toString();
  } catch {
    return null;
  }
}

export const CM_EMAIL = 'hello@platinum.dev';

// 6 characters from a-z and 2-9 without 0/o/1/l (easy to read aloud and to type).
export const CM_ID_RE = /^[a-km-np-z2-9]{6}$/;

export const CM_BOOKING: string = "https://cal.com/vukasin-kubet-zyw2ws/platinum-intro";

export const CM_LINKS: Readonly<Record<string, CmLink>> = {
  gs9yr6: { label: "n8n", headline: "Your AI Assistant's sandboxes. 35% less per hour.", offer: "Move the AI Assistant's sandboxes to Platinum. You won't pay twice while you switch.", subject: "n8n × Platinum", body: "Let's move the AI Assistant's sandboxes to Platinum." },
  tu432t: { label: "Macaly", headline: "“Hosted in the EU.” All of it?", offer: "Move one preview path to Platinum. You won't pay twice while you switch.", subject: "Macaly × Platinum", body: "Let's move one preview path to Platinum." },
  w95esh: { label: "Dust", headline: "Your agents work for weeks. Where do they sleep?", offer: "Run one long Dust task on Platinum.", subject: "Dust × Platinum", body: "Let's run one long Dust task on Platinum." },
  c7xaxq: { label: "Langdock", headline: "You're hiring someone to build this.", offer: "Bring Langdock Code's first workload up on Platinum.", subject: "Langdock × Platinum", body: "Let's bring Langdock Code's first workload up on Platinum." },
  zmn6r4: { label: "Snorkel AI", headline: "How big should an agent's sandbox be?", offer: "Move one of your environment sets to Platinum. You won't pay twice while you switch.", subject: "Snorkel AI × Platinum", body: "Let's move one of our environment sets to Platinum." },
  p7u725: { label: "Tembo", headline: "Your hardest problem was the sandbox. Still?", offer: "Run a head-to-head against your fleet.", subject: "Tembo × Platinum", body: "Let's run the head-to-head against our fleet." },
  cc8rsr: { label: "Base44", headline: "Cloudflare stops updating the old container classes after Dec 31. Then what?", offer: "Move one app path to Platinum. You won't pay twice while you switch.", subject: "Base44 × Platinum", body: "Let's move one app path to Platinum." },
  "3fcusk": { label: "Applied Compute", headline: "Hour-long rollouts. One microVM each.", offer: "Test Platinum as a second pool for your CPU rollouts.", subject: "Applied Compute × Platinum", body: "Let's test Platinum as a second pool for our CPU rollouts." },
  j5ydse: { label: "Sim", headline: "Your longest Function call. No 24-hour cap.", offer: "Test one long Function call on Platinum.", subject: "Sim × Platinum", body: "Let's test one long Function call on Platinum." },
  fkhsx2: { label: "ZenML", headline: "What would move Kitaru off Daytona?", offer: "Run Kitaru's sandbox checks on Platinum.", subject: "ZenML × Platinum", body: "Let's run Kitaru's sandbox checks on Platinum." },
  vdpq2c: { label: "Collinear", headline: "One rollout. One microVM. Docker inside.", offer: "Move one rollout to Platinum.", subject: "Collinear × Platinum", body: "Let's move one rollout to Platinum." },
  "8y9arp": { label: "Zo Computer", headline: "Your published agents run on Daytona.", offer: "Move one published agent to Platinum.", subject: "Zo Computer × Platinum", body: "Let's move one published agent to Platinum." },
  fvxrz8: { label: "Chakra Labs", headline: "Does each QC run start clean?", offer: "Run one QC batch on Platinum.", subject: "Chakra Labs × Platinum", body: "Let's run one QC batch on Platinum." },
  vamyce: { label: "Emergent", headline: "You're evaluating microVMs. Here's one.", offer: "Run a side-by-side on one environment type.", subject: "Emergent × Platinum", body: "Let's run a side-by-side on one environment type." },
  nrvxfd: { label: "Escape", headline: "Your scan overflow. One microVM each.", offer: "Test Platinum on one scan queue's overflow.", subject: "Escape × Platinum", body: "Let's test Platinum on one scan queue's overflow." },
  wpqpxx: { label: "H Company", headline: "Your Agents API hosts a browser per session.", offer: "Test Platinum as burst capacity for Agents API sessions.", subject: "H Company × Platinum", body: "Let's test Platinum as burst capacity for Agents API sessions." },
  "6732ac": { label: "Pylon", headline: "Your subprocessor page lists Modal.", offer: "Test Platinum as a second sandbox provider.", subject: "Pylon × Platinum", body: "Let's test Platinum as a second sandbox provider." },
  yhgpfp: { label: "HUD", headline: "hud serve at boot, not from a session.", offer: "Run one hud-python rollout on Platinum.", subject: "HUD × Platinum", body: "Let's run one hud-python rollout on Platinum." },
  branvp: { label: "Tasklet", offer: "Try one of your workloads on Platinum.", subject: "Tasklet × Platinum", body: "Let's try one of our workloads on Platinum." },
  k3txbc: { label: "Profound", headline: "Your review pauses count toward 8 hours.", offer: "Test your longest AI Marketer sessions on Platinum.", subject: "Profound × Platinum", body: "Let's test our longest AI Marketer sessions on Platinum." },
  wvarxu: { label: "Vybe", headline: "Your agents run on Blaxel, now Baseten.", offer: "Test one Vybe agent type on Platinum.", subject: "Vybe × Platinum", body: "Let's test one Vybe agent type on Platinum." },
  zxrah7: { label: "Anything", headline: "Your dev servers on E2B. 35% less per hour.", offer: "Test one project on Platinum.", subject: "Anything × Platinum", body: "Let's test one project on Platinum." },
  yf5h54: { label: "Composio", headline: "Sandbox billing is coming. Price a tier.", offer: "Price one sandbox tier on Platinum.", subject: "Composio × Platinum", body: "Let's price one sandbox tier on Platinum." },
  sbzxwz: { label: "Mintlify", headline: "Docs from GitHub runs on Daytona.", offer: "Test one Docs from GitHub run on Platinum.", subject: "Mintlify × Platinum", body: "Let's test one Docs from GitHub run on Platinum." },
  a56dhy: { label: "Turing", headline: "Your RL environments. One microVM each.", offer: "Run one RL environment on Platinum.", subject: "Turing × Platinum", body: "Let's run one RL environment on Platinum." },
  rj26y7: { label: "Apify", headline: "One Actor's overflow, a microVM per run.", offer: "Test one Actor's overflow runs on Platinum.", subject: "Apify × Platinum", body: "Let's test one Actor's overflow runs on Platinum." },
  r7yad9: { label: "Ploy", headline: "Your client tasks run on Blaxel, now Baseten.", offer: "Test one Ploy client task on Platinum.", subject: "Ploy × Platinum", body: "Let's test one Ploy client task on Platinum." },
  pgxywv: { label: "Vals AI", headline: "A 166-hour task wall. A 24-hour Modal cap.", offer: "Run one long Vals task on Platinum.", subject: "Vals AI × Platinum", body: "Let's run one long Vals task on Platinum." },
  h4wn6t: { label: "Lovable", headline: "One more EU provider for your scheduler.", offer: "Test Platinum as EU overflow behind the scheduler.", subject: "Lovable × Platinum", body: "Let's test Platinum as EU overflow behind the scheduler." },
  bkmud2: { label: "Hark", headline: "One more target for your osworld-v2 evals.", offer: "Run one osworld-v2 eval on Platinum.", subject: "Hark × Platinum", body: "Let's run one osworld-v2 eval on Platinum." },
  nt3736: { label: "Blackbox AI", offer: "Try one of your workloads on Platinum.", subject: "Blackbox AI × Platinum", body: "Let's try one of our workloads on Platinum." },
  tumpks: { label: "Postman", headline: "Every Agent Mode run gets its own sandbox.", offer: "Run one Agent Mode workload on Platinum.", subject: "Postman × Platinum", body: "Let's run one Agent Mode workload on Platinum." },
  wfq7vu: { label: "Rocket", headline: "Wake the preview on a page load, not a click.", offer: "Run one build session on Platinum.", subject: "Rocket × Platinum", body: "Let's run one build session on Platinum." },
  znwyqd: { label: "Handshake", offer: "Try one of your workloads on Platinum.", subject: "Handshake × Platinum", body: "Let's try one of our workloads on Platinum." },
  chwuqg: { label: "Deepnote", offer: "Try one of your workloads on Platinum.", subject: "Deepnote × Platinum", body: "Let's try one of our workloads on Platinum." },
  mk6pca: { label: "Revnu", headline: "The computer your agent works in, 35% less.", offer: "Move one account's agent computer to Platinum.", subject: "Revnu × Platinum", body: "Let's move one account's agent computer to Platinum." },
  w4rhv5: { label: "Transluce", offer: "Try one of your workloads on Platinum.", subject: "Transluce × Platinum", body: "Let's try one of our workloads on Platinum." },
  fp8vrz: { label: "Greptile", offer: "Try one of your workloads on Platinum.", subject: "Greptile × Platinum", body: "Let's try one of our workloads on Platinum." },
  ywt76z: { label: "Roboflow", offer: "Try one of your workloads on Platinum.", subject: "Roboflow × Platinum", body: "Let's try one of our workloads on Platinum." },
  buz5u8: { label: "Plivo", offer: "Try one of your workloads on Platinum.", subject: "Plivo × Platinum", body: "Let's try one of our workloads on Platinum." },
};

export function cmLink(id: string): CmLink | null {
  if (!CM_ID_RE.test(id)) return null;
  return Object.prototype.hasOwnProperty.call(CM_LINKS, id) ? CM_LINKS[id] : null;
}

export function cmMailto(link: CmLink): string {
  return `mailto:${CM_EMAIL}?subject=${encodeURIComponent(link.subject)}&body=${encodeURIComponent(link.body)}`;
}

// @vercel/analytics' track() drops an event when window.va is not defined yet, and
// this page's effect runs before the root layout's <Analytics /> effect defines it
// (children's effects run first): the scan event was lost on every first load.
// Define the same queue the library's initQueue() defines; inject() then replays it.
type VaWindow = { va?: (...params: unknown[]) => void; vaq?: unknown[][] };

export function ensureAnalyticsQueue(w: VaWindow): void {
  if (w.va) return;
  w.va = (...params: unknown[]) => {
    (w.vaq ??= []).push(params);
  };
}
