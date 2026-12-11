// FAQ — after PRICING (user-approved structure). Native <details>/<summary>
// accordion: zero JS, accessible, sharp platinum styling via landing.css
// (.pt-faq*). QA is exported as plain strings so page.tsx can mirror it into
// FAQPage JSON-LD — keep the two in sync by construction, never fork the copy.
// Every answer is doc-grounded (billing.md, sandboxes.md, config REGISTRY,
// DEPLOY.md) — no claims we don't ship.

export const FAQ_ITEMS: { q: string; a: string; links?: { href: string; label: string }[] }[] = [
  {
    q: 'What exactly is a Platinum sandbox?',
    a: 'A full microVM with its own kernel, disk, and network, hardware-isolated. That makes it a complete, ready-to-use VM, not a locked-down runtime: install packages, run daemons and long-lived processes, SSH in, expose ports, keep files. Anything you can do with a VM, you can do here. It is running in under a second, driven from the TypeScript or Python SDK, the pt CLI, the REST API, or the dashboard.',
  },
  {
    q: 'How does billing work?',
    a: 'Per-second, only while a sandbox runs: $0.0324 per vCPU-hour plus $0.0108 per GiB of RAM-hour. A stopped sandbox costs only its disk ($0.0526 per GB-month) and its snapshots. Egress to the internet is $0.04 per GiB. Snapshots, volumes, and template builds are metered too, and the billing docs list every rate. Prepaid credits, no subscription: you add credit, sandboxes spend it.',
    links: [{ href: '/docs/billing', label: 'All rates →' }],
  },
  {
    q: 'How can it cost a third less than the other sandbox clouds?',
    a: 'Platinum is Kortix Web Services, the same play Amazon ran when AWS productized the infrastructure behind Amazon.com. This is the infrastructure that runs Kortix in production today, on our own capacity-packed bare metal. We pay for it anyway, so productizing it hands you our economics instead of a hyperscaler markup.',
  },
  {
    q: 'Can I migrate from my current provider?',
    a: 'Yes. Coming from Daytona or E2B, the SDK is a drop-in: point it at Platinum with a Platinum API key, no code changes. From Modal or anywhere else, any Docker image becomes a bootable template and the SDK shapes will feel familiar. We subsidize all migration costs and take over your existing contract when you move.',
    links: [
      { href: '/docs/sdk/daytona', label: 'Daytona drop-in docs →' },
      { href: '/docs/sdk/e2b', label: 'E2B drop-in docs →' },
      { href: '/contact', label: 'Talk to us about migrating →' },
    ],
  },
  {
    q: 'How big can a sandbox be, and how many can I run?',
    a: 'Up to 16 vCPU, 32 GB RAM, and 100 GB disk per sandbox. Limits rise automatically as your org verifies and pays: a new org runs 4 vCPU in total, $25 paid lifts that to 64 vCPU, $100 to 128, and the top tier runs 512. Stopped sandboxes do not count. Larger shapes and pools by arrangement.',
    links: [{ href: '/docs/billing#sandbox-limits', label: 'Limits by tier →' }],
  },
  {
    q: 'Do sandboxes keep their state?',
    a: 'Yes. Stop saves memory, CPU state and every running process, and start resumes them where they were. A stopped sandbox bills only its disk: $0.0526 per GB-month, about $1 a month for 20 GB. Each stop reports memory_saved and each start reports restore, and the docs list the cases that keep only the disk. Network connections open at the stop drop. Snapshots and forks copy the disk only. Long-stopped sandboxes are archived to durable storage and resume from there.',
    links: [{ href: '/docs/sandboxes-lifecycle#check-what-a-stop-kept', label: 'What a stop saves →' }],
  },
  {
    q: 'Can a sandbox grow while it runs?',
    a: 'Yes. Disk grows in place, and the guest sees it within a second. CPU and memory change in place on hosts that support it, up to the maximum the sandbox booted with. Processes keep running, and billing follows the new size from that moment.',
    links: [{ href: '/docs/sandboxes-resize#change-vcpu-and-memory', label: 'Resize docs →' }],
  },
  {
    q: 'Can an agent use an API key it cannot read?',
    a: 'Yes. Store the key as a secret. The sandbox never receives it: the egress proxy writes it into the request header, only for the exact hosts you allow, over HTTPS.',
    links: [{ href: '/docs/secrets', label: 'Secrets docs →' }],
  },
  {
    q: 'Can I run Platinum on-prem?',
    a: 'Yes. Platinum is available as a licensed on-prem deployment: the full platform on your hardware, set up and supported by us. It is not self-serve; talk to us and we will scope it together.',
    links: [{ href: '/contact', label: 'Ask about on-prem →' }],
  },
];

// `items`: a variant page (/v3) can pass its own list; the home page uses FAQ_ITEMS.
export default function Faq({ items = FAQ_ITEMS }: { items?: typeof FAQ_ITEMS }) {
  return (
    <div>
      {items.map((f) => (
        <details key={f.q} className="pt-faq">
          <summary className="pt-faq-q">
            <span>{f.q}</span>
            <span className="pt-faq-mark" aria-hidden>
              <svg width="11" height="11" viewBox="0 0 12 12" fill="none">
                <path d="M4.5 2.5 L8 6 L4.5 9.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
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
