import type { Metadata } from 'next';
import { LegalShell } from '../_legal/legal-shell';
import { AUTOMATION_POLICY } from '@/lib/agent-discovery';

export const metadata: Metadata = {
  title: 'Privacy Policy',   // layout.tsx template: "Privacy Policy — Platinum"
  description: 'How Platinum collects, uses, and protects your information.',
  alternates: { canonical: '/privacy' },
};

export default function PrivacyPage() {
  return (
    <LegalShell
      path="/privacy"
      title="Privacy Policy"
      effective="November 9, 2026"
      intro="This Privacy Policy explains how Kortix AI Corp (“Kortix”, “we”, “us”) collects, uses, shares, and protects information in connection with the Platinum platform at platinum.dev (the “Service”). It applies to our website, API, SDKs, CLI, and dashboard. By using the Service you agree to this Policy."
    >
      <h2>1. Information We Collect</h2>
      <h3>Information you provide</h3>
      <ul>
        <li><strong>Account &amp; organization</strong> — your name, email address, and organization details, provided directly or through a sign-in provider such as Google.</li>
        <li><strong>Billing</strong> — payment details are collected and processed by our payment provider (Stripe); we do not store full card numbers.</li>
        <li><strong>Your Content</strong> — the code, files, container images, environment variables, and other data you upload to or run in your sandboxes, templates, volumes, and shares.</li>
        <li><strong>Support</strong> — information you send us when you contact support.</li>
      </ul>
      <h3>Information collected automatically</h3>
      <ul>
        <li><strong>Usage &amp; API logs</strong> — requests to the Service, including timestamps, endpoints, sandbox and resource identifiers, and outcomes.</li>
        <li><strong>Device &amp; connection</strong> — IP address, browser/agent, and similar technical data.</li>
        <li><strong>Raw User-Agent headers</strong> — we retain the complete User-Agent request header from website page/public-resource and API traffic for operational observability, not just traffic identified as automated. Identical website headers may be coalesced within a short interval; these observations are not a total request counter. Framework static bundles and image optimization requests are excluded from website reporting. Website collection sends only that header to our API, without the request's cookies, authorization, URL, or IP address. Operator contact details in the header are retained as part of the raw value; no email extraction is performed. {AUTOMATION_POLICY} See our <a href="/automation.md">automation policy</a>. Never include credentials, tokens, or private account data in this header.</li>
        <li><strong>Audit events</strong> — security-relevant actions (for example, key creation, sign-ins, and administrative changes) recorded to operate and secure the Service.</li>
        <li><strong>Analytics</strong> — aggregate, privacy-preserving website analytics.</li>
        <li><strong>Card links</strong> — when you open a platinum.dev/cm link from a card we sent you, we record the time, the device type (for example, iPhone), and the approximate city and country; where the page offers a choice, we also record which one you pick. This record does not include your IP address, your User-Agent header, or a cookie.</li>
      </ul>

      <h2>2. How We Use Information</h2>
      <ul>
        <li>to provide, operate, and maintain the Service — creating and running your sandboxes and related resources;</li>
        <li>to meter usage, bill you, and prevent fraud;</li>
        <li>to secure the Service, detect and prevent abuse, and enforce our Terms;</li>
        <li>to provide support and communicate with you about the Service; and</li>
        <li>to understand usage and improve reliability, performance, and features.</li>
      </ul>

      <h2>3. Your Sandbox Data</h2>
      <p>
        To run the Service, we store the data that makes up your sandboxes — including root
        filesystems, snapshots, volumes, and shared files — on infrastructure we operate. We treat
        this data as confidential. We access the contents of your sandboxes and stored data{' '}
        <strong>only</strong> as needed to operate, secure, or support the Service, to prevent or
        investigate abuse, or where required by law. We do not use the contents of your sandboxes
        to train models, and we do not sell your data.
      </p>

      <h2>4. How We Share Information</h2>
      <p>We do not sell personal information. We share information only:</p>
      <ul>
        <li>with <strong>service providers</strong> that help us run the Service (for example, cloud and datacenter infrastructure, our payment provider, and email/communication providers), under confidentiality obligations and only as needed;</li>
        <li>for <strong>legal and safety</strong> reasons — to comply with law or valid legal process, enforce our Terms, or protect the rights, safety, and security of Kortix, our users, or the public; and</li>
        <li>in a <strong>business transfer</strong> — as part of a merger, acquisition, financing, or sale of assets, subject to this Policy.</li>
      </ul>

      <h2>5. Data Retention</h2>
      <p>
        We retain account information for as long as your account is active and as needed to
        provide the Service and meet legal obligations. Sandboxes and their data follow the
        lifecycle you configure — for example, idle sandboxes may auto-stop, and stopped sandboxes
        may be archived and later deleted per your retention settings. When you delete a resource
        or close your account, we delete or de-identify the associated data within a reasonable
        period, except where retention is required by law.
      </p>

      <h2>6. Security</h2>
      <p>
        Security is central to how Platinum is built. Each sandbox runs in its own hardware-isolated
        virtual machine (KVM), not a shared container runtime. Sensitive credentials are encrypted
        at rest (AES-256-GCM), control-plane–to-host communication uses mutual TLS with an
        allowlist, and access is scoped per organization. No method of transmission or storage is
        completely secure, so we cannot guarantee absolute security; if a breach affecting your
        information occurs, we will notify you as required by law.
      </p>

      <h2>7. Your Rights &amp; Choices</h2>
      <p>
        Depending on where you live, you may have the right to access, correct, delete, or export
        your personal information, or to object to or restrict certain processing. You can manage
        much of your data in the dashboard, or contact us at{' '}
        <a href="mailto:legal@kortix.com">legal@kortix.com</a> to exercise these rights. We will not
        discriminate against you for exercising them.
      </p>

      <h2>8. International Transfers</h2>
      <p>
        We operate infrastructure in one or more regions and may process and store information in
        countries other than your own. Where required, we use appropriate safeguards for such
        transfers. You may choose the region in which your sandboxes run where that option is
        available.
      </p>

      <h2>9. Cookies</h2>
      <p>
        We use a small number of cookies and similar technologies — primarily a session cookie to
        keep you signed in to the dashboard, and privacy-preserving analytics to understand
        aggregate site usage. We do not use advertising cookies.
      </p>

      <h2>10. Children</h2>
      <p>
        The Service is not directed to, and may not be used by, anyone under 18 years of age. We do
        not knowingly collect personal information from children.
      </p>

      <h2>11. Changes to This Policy</h2>
      <p>
        We may update this Policy from time to time. If we make material changes, we will update
        the “Effective” date above and, where appropriate, provide additional notice.
      </p>

      <h2>12. Contact</h2>
      <p>
        Kortix AI Corp, 701 Tillery Street, Unit 12-2521, Austin, Texas 78702, United States.
        Privacy inquiries: <a href="mailto:legal@kortix.com">legal@kortix.com</a> · General:{' '}
        <a href="mailto:info@kortix.com">info@kortix.com</a>.
      </p>
    </LegalShell>
  );
}
