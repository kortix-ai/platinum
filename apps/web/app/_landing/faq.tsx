// FAQ — after PRICING (user-approved structure). Native <details>/<summary>
// accordion: zero JS, accessible, sharp platinum styling via landing.css
// (.pt-faq*). QA is exported as plain strings so page.tsx can mirror it into
// FAQPage JSON-LD — keep the two in sync by construction, never fork the copy.
// Every answer is doc-grounded (billing.md, sandboxes.md, config REGISTRY,
// DEPLOY.md) — no claims we don't ship.

export const FAQ_ITEMS: { q: string; a: string; links?: { href: string; label: string }[] }[] = [
  {
    q: 'What exactly is a Platinum sandbox?',
    a: 'A full microVM with its own kernel, disk, and network, hardware-isolated. That makes it a complete, ready-to-use VM, not a locked-down runtime: install packages, run daemons and long-lived processes, SSH in, expose ports, keep files. Anything you can do with a VM, you can do here. It boots in about 400 ms, driven from the TypeScript or Python SDK, the pt CLI, the REST API, or the dashboard.',
  },
  {
    q: 'How does billing work?',
    a: 'Per-second, only while a sandbox runs: $0.0324 per vCPU-hour plus $0.0108 per GB of RAM-hour. A stopped sandbox costs at most its disk ($0.0526 per GB-month). Prepaid credits, no subscription. New accounts get $10 free.',
  },
  {
    q: 'How can it cost a third less than the other sandbox clouds?',
    a: 'Platinum is Kortix Web Services, the same play Amazon ran when AWS productized the infrastructure behind Amazon.com. This is the infrastructure that runs Kortix in production today, on our own capacity-packed bare metal. We pay for it anyway, so productizing it hands you our economics instead of a hyperscaler markup.',
  },
  {
    q: 'Can I migrate from my current provider?',
    a: 'Yes. Coming from Daytona, the SDK is a drop-in: point it at Platinum with a Platinum API key, no code changes. From E2B, Modal, or anywhere else, any Docker image becomes a bootable template and the SDK shapes will feel familiar. We subsidize all migration costs and take over your existing contract when you move.',
    links: [
      { href: '/docs/sdk/daytona', label: 'Daytona drop-in docs →' },
      { href: '/contact', label: 'Talk to us about migrating →' },
    ],
  },
  {
    q: 'How big can a sandbox be, and how many can I run?',
    a: 'Up to 16 vCPU, 32 GB RAM, and 100 GB disk per sandbox by default. Larger shapes are available on request. Hundreds of concurrent sandboxes per org out of the box, and more by arrangement. The fleet is capacity-aware, not artificially capped.',
  },
  {
    q: 'Do sandboxes keep their state?',
    a: 'Yes. Stop a sandbox and resume it later exactly where it was; snapshot a running box and fork identical copies on demand. Long-stopped sandboxes are archived to durable storage and resume from there. State is never silently deleted.',
  },
  {
    q: 'Can I run Platinum on-prem?',
    a: 'Yes. Platinum is available as a licensed on-prem deployment: the full platform on your hardware, set up and supported by us. It is not self-serve; talk to us and we will scope it together.',
    links: [{ href: '/contact', label: 'Ask about on-prem →' }],
  },
];

export default function Faq() {
  return (
    // .pt-faq-plate is the dashed drafting boundary + corner marks (landing.css,
    // RIGHT-PANE DRAFTING FRAME). Items carry only a top hairline — the plate
    // closes the list at the bottom, so there is no doubled rule between rows.
    <div className="pt-faq-plate">
      {FAQ_ITEMS.map((f) => (
        <details key={f.q} className="pt-faq">
          <summary className="pt-faq-q">
            <span>{f.q}</span>
            {/* a plus that drops its vertical stroke when the row opens —
                machined, and it never spins like a chevron */}
            <span className="pt-faq-mark" aria-hidden>
              <svg width="9" height="9" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round">
                <line x1="1" y1="5" x2="9" y2="5" />
                <line className="pt-faq-mark-v" x1="5" y1="1" x2="5" y2="9" />
              </svg>
            </span>
          </summary>
          <div className="pt-faq-a" style={{ maxWidth: 760 }}>
            {f.a}
            {f.links?.map((l) => (
              <a key={l.href} href={l.href} className="mr-4" style={{ display: 'inline-block', marginTop: 8, color: 'var(--pt-100)', textDecoration: 'underline', textUnderlineOffset: 3 }}>
                {l.label}
              </a>
            ))}
          </div>
        </details>
      ))}
    </div>
  );
}
