// platinum.dev/cm/<id>: the QR printed on a mailed card (one id per card).
//
// The page (app/cm/[id]) records the scan, then opens a drafted email. The QR holds
// only this short URL, so it prints as a version-2 code instead of the version 8-10
// a whole mailto needs, and a scan is countable per card (a Vercel Web Analytics
// page view on /cm/<id> plus a named "qr_scan" event carrying the id).
//
// No personal data here: the label and subject name the company, the body is the
// drafted reply line, with no recipient name, email or address.

export type CmLink = { label: string; subject: string; body: string };

export const CM_EMAIL = 'hello@platinum.dev';

// 6 characters from a-z and 2-9 without 0/o/1/l (easy to read aloud and to type).
export const CM_ID_RE = /^[a-km-np-z2-9]{6}$/;

export const CM_LINKS: Readonly<Record<string, CmLink>> = {
  gs9yr6: { label: "n8n", subject: "n8n × Platinum", body: "Let's move the AI Assistant's sandboxes to Platinum and compare the cost." },
  tu432t: { label: "Macaly", subject: "Macaly × Platinum", body: "Let's port one preview path to Platinum." },
  w95esh: { label: "Dust", subject: "Dust × Platinum", body: "Let's run one long Dust task on Platinum." },
  c7xaxq: { label: "Langdock", subject: "Langdock × Platinum", body: "Let's bring Langdock Code's first workload up on Platinum." },
  zmn6r4: { label: "Snorkel AI", subject: "Snorkel AI × Platinum", body: "Let's run one of our environment sets on Platinum." },
  p7u725: { label: "Tembo", subject: "Tembo × Platinum", body: "Let's run the head-to-head against our fleet." },
  cc8rsr: { label: "Base44", subject: "Base44 × Platinum", body: "Let's port one app path to Platinum." },
};

export function cmLink(id: string): CmLink | null {
  if (!CM_ID_RE.test(id)) return null;
  return Object.prototype.hasOwnProperty.call(CM_LINKS, id) ? CM_LINKS[id] : null;
}

export function cmMailto(link: CmLink): string {
  return `mailto:${CM_EMAIL}?subject=${encodeURIComponent(link.subject)}&body=${encodeURIComponent(link.body)}`;
}
