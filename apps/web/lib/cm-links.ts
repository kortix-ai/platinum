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

export type CmLink = { label: string; offer: string; subject: string; body: string };

export const CM_EMAIL = 'hello@platinum.dev';

// 6 characters from a-z and 2-9 without 0/o/1/l (easy to read aloud and to type).
export const CM_ID_RE = /^[a-km-np-z2-9]{6}$/;

export const CM_LINKS: Readonly<Record<string, CmLink>> = {
  gs9yr6: { label: "n8n", offer: "Move the AI Assistant's sandboxes to Platinum. You won't pay twice while you switch.", subject: "n8n × Platinum", body: "Let's move the AI Assistant's sandboxes to Platinum." },
  tu432t: { label: "Macaly", offer: "Move one preview path to Platinum. You won't pay twice while you switch.", subject: "Macaly × Platinum", body: "Let's move one preview path to Platinum." },
  w95esh: { label: "Dust", offer: "Run one long Dust task on Platinum.", subject: "Dust × Platinum", body: "Let's run one long Dust task on Platinum." },
  c7xaxq: { label: "Langdock", offer: "Bring Langdock Code's first workload up on Platinum.", subject: "Langdock × Platinum", body: "Let's bring Langdock Code's first workload up on Platinum." },
  zmn6r4: { label: "Snorkel AI", offer: "Move one of your environment sets to Platinum. You won't pay twice while you switch.", subject: "Snorkel AI × Platinum", body: "Let's move one of our environment sets to Platinum." },
  p7u725: { label: "Tembo", offer: "Run a head-to-head against your fleet.", subject: "Tembo × Platinum", body: "Let's run the head-to-head against our fleet." },
  cc8rsr: { label: "Base44", offer: "Move one app path to Platinum. You won't pay twice while you switch.", subject: "Base44 × Platinum", body: "Let's move one app path to Platinum." },
  "3fcusk": { label: "Applied Compute", offer: "Try one of your workloads on Platinum.", subject: "Applied Compute × Platinum", body: "Let's try one of our workloads on Platinum." },
  j5ydse: { label: "Sim", offer: "Try one of your workloads on Platinum.", subject: "Sim × Platinum", body: "Let's try one of our workloads on Platinum." },
  fkhsx2: { label: "ZenML GmbH", offer: "Try one of your workloads on Platinum.", subject: "ZenML GmbH × Platinum", body: "Let's try one of our workloads on Platinum." },
  vdpq2c: { label: "Collinear", offer: "Try one of your workloads on Platinum.", subject: "Collinear × Platinum", body: "Let's try one of our workloads on Platinum." },
  "8y9arp": { label: "Zo Computer", offer: "Try one of your workloads on Platinum.", subject: "Zo Computer × Platinum", body: "Let's try one of our workloads on Platinum." },
  fvxrz8: { label: "Chakra Labs", offer: "Try one of your workloads on Platinum.", subject: "Chakra Labs × Platinum", body: "Let's try one of our workloads on Platinum." },
  vamyce: { label: "Emergent", offer: "Try one of your workloads on Platinum.", subject: "Emergent × Platinum", body: "Let's try one of our workloads on Platinum." },
  nrvxfd: { label: "Escape", offer: "Try one of your workloads on Platinum.", subject: "Escape × Platinum", body: "Let's try one of our workloads on Platinum." },
  wpqpxx: { label: "H Company", offer: "Try one of your workloads on Platinum.", subject: "H Company × Platinum", body: "Let's try one of our workloads on Platinum." },
  "6732ac": { label: "Pylon", offer: "Try one of your workloads on Platinum.", subject: "Pylon × Platinum", body: "Let's try one of our workloads on Platinum." },
  yhgpfp: { label: "HUD", offer: "Try one of your workloads on Platinum.", subject: "HUD × Platinum", body: "Let's try one of our workloads on Platinum." },
  branvp: { label: "Tasklet", offer: "Try one of your workloads on Platinum.", subject: "Tasklet × Platinum", body: "Let's try one of our workloads on Platinum." },
  k3txbc: { label: "Profound", offer: "Try one of your workloads on Platinum.", subject: "Profound × Platinum", body: "Let's try one of our workloads on Platinum." },
  wvarxu: { label: "Vybe", offer: "Try one of your workloads on Platinum.", subject: "Vybe × Platinum", body: "Let's try one of our workloads on Platinum." },
  zxrah7: { label: "Anything", offer: "Try one of your workloads on Platinum.", subject: "Anything × Platinum", body: "Let's try one of our workloads on Platinum." },
  yf5h54: { label: "Composio", offer: "Try one of your workloads on Platinum.", subject: "Composio × Platinum", body: "Let's try one of our workloads on Platinum." },
  sbzxwz: { label: "Mintlify", offer: "Try one of your workloads on Platinum.", subject: "Mintlify × Platinum", body: "Let's try one of our workloads on Platinum." },
  a56dhy: { label: "Turing", offer: "Try one of your workloads on Platinum.", subject: "Turing × Platinum", body: "Let's try one of our workloads on Platinum." },
  rj26y7: { label: "Apify", offer: "Try one of your workloads on Platinum.", subject: "Apify × Platinum", body: "Let's try one of our workloads on Platinum." },
  r7yad9: { label: "Ploy", offer: "Try one of your workloads on Platinum.", subject: "Ploy × Platinum", body: "Let's try one of our workloads on Platinum." },
  pgxywv: { label: "Vals AI", offer: "Try one of your workloads on Platinum.", subject: "Vals AI × Platinum", body: "Let's try one of our workloads on Platinum." },
  h4wn6t: { label: "Lovable", offer: "Try one of your workloads on Platinum.", subject: "Lovable × Platinum", body: "Let's try one of our workloads on Platinum." },
  bkmud2: { label: "Hark", offer: "Try one of your workloads on Platinum.", subject: "Hark × Platinum", body: "Let's try one of our workloads on Platinum." },
  nt3736: { label: "Blackbox AI", offer: "Try one of your workloads on Platinum.", subject: "Blackbox AI × Platinum", body: "Let's try one of our workloads on Platinum." },
  tumpks: { label: "Postman", offer: "Try one of your workloads on Platinum.", subject: "Postman × Platinum", body: "Let's try one of our workloads on Platinum." },
  wfq7vu: { label: "Rocket.new", offer: "Try one of your workloads on Platinum.", subject: "Rocket.new × Platinum", body: "Let's try one of our workloads on Platinum." },
  znwyqd: { label: "Handshake", offer: "Try one of your workloads on Platinum.", subject: "Handshake × Platinum", body: "Let's try one of our workloads on Platinum." },
  chwuqg: { label: "Deepnote", offer: "Try one of your workloads on Platinum.", subject: "Deepnote × Platinum", body: "Let's try one of our workloads on Platinum." },
  mk6pca: { label: "Revnu", offer: "Try one of your workloads on Platinum.", subject: "Revnu × Platinum", body: "Let's try one of our workloads on Platinum." },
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
