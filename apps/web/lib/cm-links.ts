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

// "Book a call": the owner's booking page, CM_BOOKING (generated from abm/mail/copy.md by cmlinks.py: the owner's
// Cal.com "Platinum intro"), overridden by the deployment's CM_BOOKING_URL; never per card. https only, no
// credentials in it; empty or anything else: no booking link, and the page offers the email alone. Tagged so a
// booking says where it came from: a card (utm_source=card, utm_content=cm_<id>, like ref=cm_<id> on the dashboard
// link) or /contact (utm_source=site). A tag the configured URL already carries is kept.
export function bookingUrl(tags: Record<string, string>, raw: string | undefined = process.env.CM_BOOKING_URL || CM_BOOKING): string | null {
  const v = (raw ?? '').trim();
  if (!v) return null;
  let u: URL;
  try { u = new URL(v); } catch { return null; }
  if (u.protocol !== 'https:' || !u.hostname || u.username || u.password) return null;
  for (const [k, val] of Object.entries(tags)) if (!u.searchParams.has(k)) u.searchParams.set(k, val);
  return u.toString();
}

export function cmBookingUrl(id: string, raw: string | undefined = process.env.CM_BOOKING_URL || CM_BOOKING): string | null {
  return bookingUrl({ utm_source: 'card', utm_content: `cm_${id}` }, raw);
}

export const CM_EMAIL = 'hello@platinum.dev';

// 6 characters from a-z and 2-9 without 0/o/1/l (easy to read aloud and to type).
export const CM_ID_RE = /^[a-km-np-z2-9]{6}$/;

export const CM_BOOKING: string = "https://cal.com/vukasin-kubet-zyw2ws/platinum-intro";

export const CM_LINKS: Readonly<Record<string, CmLink>> = {
  gs9yr6: { label: "n8n", headline: "Your AI Assistant’s sandboxes. 35% less per hour.", offer: "The sandbox your AI Assistant runs on Daytona, for 35% less than Daytona’s on-demand list. Two environment variables and one template to try it.", subject: "n8n × Platinum", body: "Let's move the AI Assistant's sandboxes to Platinum." },
  tu432t: { label: "Macaly", headline: "Your app stays in the EU. Its sandbox doesn’t.", offer: "Move one preview path to Platinum. You won’t pay twice while you switch.", subject: "Macaly × Platinum", body: "Let's move one preview path to Platinum." },
  w95esh: { label: "Dust", headline: "Agents that work for weeks.", offer: "Agents that wait for days pause with their memory where it can be kept, paying for disk, not compute, in an EU region. Try one long task.", subject: "Dust × Platinum", body: "Let's run one long Dust task on Platinum." },
  c7xaxq: { label: "Langdock", headline: "You’re hiring someone to build this.", offer: "Three of the four today: a microVM per sandbox, persistent disks, and pause that keeps memory where it can. Put Langdock Code on it first.", subject: "Langdock × Platinum", body: "Let's bring Langdock Code's first workload up on Platinum." },
  zmn6r4: { label: "Snorkel AI", headline: "How big should an agent’s sandbox be?", offer: "Size each sandbox’s CPU, RAM and disk to the task, for 35% less than Daytona’s on-demand list. Your GPU work stays where it is.", subject: "Snorkel AI × Platinum", body: "Let's move one of our environment sets to Platinum." },
  p7u725: { label: "Tembo", headline: "Your hardest problem was the sandbox. Still?", offer: "Run a head-to-head against your fleet.", subject: "Tembo × Platinum", body: "Let's run the head-to-head against our fleet." },
  cc8rsr: { label: "Base44", headline: "Cloudflare stops updating the old container classes after Dec 31. Then what?", offer: "Move one app path to Platinum. You won’t pay twice while you switch.", subject: "Base44 × Platinum", body: "Let's move one app path to Platinum." },
  "3fcusk": { label: "Applied Compute", headline: "Hour-long rollouts. One microVM each.", offer: "Each rollout in its own microVM, for 55% less than Modal’s sandbox rate. Run one batch of hour-long rollouts side by side.", subject: "Applied Compute × Platinum", body: "Let's test Platinum as a second pool for our CPU rollouts." },
  j5ydse: { label: "Sim", headline: "Your longest Function call. No 24-hour cap.", offer: "E2B ends a Function call at 24 hours. A Platinum sandbox has no runtime cap, so bring your longest one and watch it finish.", subject: "Sim × Platinum", body: "Let's test one long Function call on Platinum." },
  fkhsx2: { label: "ZenML", headline: "What would move Kitaru off Daytona?", offer: "Pause with memory where it can, a memory_saved flag that tells you whether it did, and no runtime cap. Run Kitaru’s checklist against it.", subject: "ZenML × Platinum", body: "Let's run Kitaru's sandbox checks on Platinum." },
  vdpq2c: { label: "Collinear", headline: "One rollout. One microVM. Docker inside.", offer: "Docker inside one microVM per rollout, from your environment’s template, for 35% less than Daytona’s on-demand list. Move one rollout and see.", subject: "Collinear × Platinum", body: "Let's move one rollout to Platinum." },
  "8y9arp": { label: "Zo Computer", headline: "Your published agents run on Daytona.", offer: "A published agent in a microVM with its own kernel and no idle auto-stop, for 35% less than Daytona’s on-demand list. Try one agent.", subject: "Zo Computer × Platinum", body: "Let's move one published agent to Platinum." },
  fvxrz8: { label: "Chakra Labs", headline: "A clean microVM for every QC run.", offer: "Every QC run on a fresh microVM with its own kernel, billed per second. Run one batch and compare.", subject: "Chakra Labs × Platinum", body: "Let's run one QC batch on Platinum." },
  vamyce: { label: "Emergent", headline: "You were evaluating microVMs. Here’s one.", offer: "Every sandbox is a microVM with its own kernel and a disk that persists, at $0.108 per 2 vCPU / 4 GiB hour. Put one environment type side by side.", subject: "Emergent × Platinum", body: "Let's run a side-by-side on one environment type." },
  nrvxfd: { label: "Escape", headline: "Your scan overflow. One microVM each.", offer: "Each scan in its own microVM and kernel, billed per second, in an EU region. Send one queue’s overflow and compare.", subject: "Escape × Platinum", body: "Let's test Platinum on one scan queue's overflow." },
  wpqpxx: { label: "H Company", headline: "No sandbox to provision. For your customers.", offer: "A microVM per session from your own image, in an EU region, with memory kept on pause where it can. Try it as burst capacity.", subject: "H Company × Platinum", body: "Let's test Platinum as burst capacity for Agents API sessions." },
  "6732ac": { label: "Pylon", headline: "Your subprocessor page lists Modal.", offer: "A microVM per sandbox for $0.108 an hour, 55% less than Modal’s sandbox rate. Test it as a second provider.", subject: "Pylon × Platinum", body: "Let's test Platinum as a second sandbox provider." },
  yhgpfp: { label: "HUD", headline: "hud serve at boot, not from a session.", offer: "Your image’s own CMD starts hud serve at boot, supervised, for 35% less than Daytona’s on-demand list. Run one rollout and see.", subject: "HUD × Platinum", body: "Let's run one hud-python rollout on Platinum." },
  branvp: { label: "Tasklet", offer: "Try one of your workloads on Platinum.", subject: "Tasklet × Platinum", body: "Let's try one of our workloads on Platinum." },
  k3txbc: { label: "Profound", headline: "Lambda MicroVMs count your review pauses.", offer: "No runtime cap, so a session can stay paused through a long review and keep its memory where it can. Try one AI Marketer session.", subject: "Profound × Platinum", body: "Let's test our longest AI Marketer sessions on Platinum." },
  wvarxu: { label: "Vybe", headline: "Your agents run on Blaxel, now part of Baseten.", offer: "An independent sandbox company: a microVM per agent, with an egress allow-list you can change while it runs (a policy, not a hard boundary). Try one agent.", subject: "Vybe × Platinum", body: "Let's test one Vybe agent type on Platinum." },
  zxrah7: { label: "Anything", headline: "Your dev servers on E2B. 35% less per hour.", offer: "Stopped projects keep their memory where it can be kept and pick up where they left off, for 35% less than E2B per hour. Try one dev server.", subject: "Anything × Platinum", body: "Let's test one project on Platinum." },
  yf5h54: { label: "Composio", headline: "Sandbox billing is coming. Price a tier.", offer: "A microVM per sandbox for 35% less than E2B per hour, to price your sandbox tiers against. Run one Workbench session.", subject: "Composio × Platinum", body: "Let's price one sandbox tier on Platinum." },
  sbzxwz: { label: "Mintlify", headline: "Docs from GitHub runs on Daytona.", offer: "Each Docs from GitHub run in its own microVM with no idle auto-stop, for 35% less than Daytona’s on-demand list. Try one request.", subject: "Mintlify × Platinum", body: "Let's test one Docs from GitHub run on Platinum." },
  a56dhy: { label: "Turing", headline: "Your RL environments. One microVM each.", offer: "Each RL environment in its own microVM, for 35% less than Daytona’s on-demand list. Test one environment.", subject: "Turing × Platinum", body: "Let's run one RL environment on Platinum." },
  rj26y7: { label: "Apify", headline: "One Actor’s overflow, a microVM per run.", offer: "A capped share of one Actor’s runs, each in its own microVM, billed per second, in an EU region. Try one Actor.", subject: "Apify × Platinum", body: "Let's test one Actor's overflow runs on Platinum." },
  r7yad9: { label: "Ploy", headline: "Your client tasks run on Blaxel, now part of Baseten.", offer: "An independent sandbox company: a microVM per client task. Try one task.", subject: "Ploy × Platinum", body: "Let's test one Ploy client task on Platinum." },
  pgxywv: { label: "Vals AI", headline: "A 166-hour wall. A 24-hour Modal cap.", offer: "No runtime cap for your 166-hour tasks, and 55% less than Modal’s sandbox rate. Try one long task.", subject: "Vals AI × Platinum", body: "Let's run one long Vals task on Platinum." },
  h4wn6t: { label: "Lovable", headline: "One more EU provider for your scheduler.", offer: "Test Platinum as EU overflow behind the scheduler.", subject: "Lovable × Platinum", body: "Let's test Platinum as EU overflow behind the scheduler." },
  bkmud2: { label: "Hark", headline: "Your osworld-v2 trials. 35% less per hour.", offer: "Each osworld-v2 trial in a microVM from your own image, for 35% less than E2B per hour. Point one eval at it.", subject: "Hark × Platinum", body: "Let's run one osworld-v2 eval on Platinum." },
  nt3736: { label: "Blackbox AI", offer: "Try one of your workloads on Platinum.", subject: "Blackbox AI × Platinum", body: "Let's try one of our workloads on Platinum." },
  tumpks: { label: "Postman", headline: "Every Agent Mode run gets its own sandbox.", offer: "Each Agent Mode run in its own microVM, for 35% less than Daytona’s on-demand list. Run one agent type side by side.", subject: "Postman × Platinum", body: "Let's run one Agent Mode workload on Platinum." },
  wfq7vu: { label: "Rocket", headline: "Wake the preview on a page load, not a click.", offer: "A stopped sandbox bills no compute and wakes when someone opens its preview. Try one build session.", subject: "Rocket × Platinum", body: "Let's run one build session on Platinum." },
  znwyqd: { label: "Handshake", offer: "Try one of your workloads on Platinum.", subject: "Handshake × Platinum", body: "Let's try one of our workloads on Platinum." },
  chwuqg: { label: "Deepnote", offer: "Try one of your workloads on Platinum.", subject: "Deepnote × Platinum", body: "Let's try one of our workloads on Platinum." },
  mk6pca: { label: "Revnu", headline: "The computer your agent works in, 35% less.", offer: "The computer your agent works in, as a microVM with no runtime cap, for 35% less than E2B per hour. Try one.", subject: "Revnu × Platinum", body: "Let's move one account's agent computer to Platinum." },
  w4rhv5: { label: "Transluce", offer: "Try one of your workloads on Platinum.", subject: "Transluce × Platinum", body: "Let's try one of our workloads on Platinum." },
  fp8vrz: { label: "Greptile", offer: "Try one of your workloads on Platinum.", subject: "Greptile × Platinum", body: "Let's try one of our workloads on Platinum." },
  ywt76z: { label: "Roboflow", offer: "Try one of your workloads on Platinum.", subject: "Roboflow × Platinum", body: "Let's try one of our workloads on Platinum." },
  buz5u8: { label: "Plivo", offer: "Try one of your workloads on Platinum.", subject: "Plivo × Platinum", body: "Let's try one of our workloads on Platinum." },
  tbympc: { label: "Julius AI", headline: "MicroVM isolation, without building it.", offer: "Each analysis in a microVM with its own kernel, built from your own image, keeping its memory where it can between turns. Try one shard as overflow.", subject: "Julius AI × Platinum", body: "Let's test one shard of Julius analyses on Platinum." },
  awmdj6: { label: "Ellipsis", headline: "Your environments, 35% less per hour.", offer: "Each environment in a microVM with its own kernel, $0.108 per 2 vCPU / 4 GiB hour instead of $0.166, keeping memory where it can. Try one environment type.", subject: "Ellipsis × Platinum", body: "Let's run one Ellipsis environment type on Platinum." },
  w5n7ak: { label: "Apollo Research", headline: "Each eval agent in its own microVM.", offer: "Each eval agent in a microVM with its own kernel, built from your eval image, in an EU region. Run one eval next to your current sandboxes.", subject: "Apollo Research × Platinum", body: "Let's run one Apollo eval on Platinum." },
  bdg2hs: { label: "SambaNova", headline: "Deep research on Daytona. 35% less per hour.", offer: "Each sandbox in its own microVM, for 35% less than Daytona’s on-demand list: $0.108 instead of $0.166 per 2 vCPU / 4 GiB hour. Try one workload.", subject: "SambaNova × Platinum", body: "Let's run one SambaNova benchmarking workload on Platinum." },
  qkyu9b: { label: "Thinking Machines", headline: "One more backend for tinker-cookbook.", offer: "Each sandbox in a microVM with its own kernel, for 55% less than Modal’s sandbox rate: $0.108 vs $0.238 per 2 vCPU / 4 GiB hour. Add a backend.", subject: "Thinking Machines × Platinum", body: "Let's add a Platinum backend to tinker-cookbook." },
  het5x4: { label: "WRITER", headline: "Daytona is on your subprocessor list.", offer: "Each sandbox in a microVM with its own kernel, in an EU region, 35% less than Daytona’s on-demand list: $0.108 instead of $0.166. Try one workload.", subject: "WRITER × Platinum", body: "Let's run one WRITER agent workload on Platinum." },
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
