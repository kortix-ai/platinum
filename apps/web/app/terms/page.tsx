import type { Metadata } from 'next';
import { LegalShell } from '../_legal/legal-shell';

export const metadata: Metadata = {
  title: 'Terms of Service',   // layout.tsx template: "Terms of Service — Platinum"
  description: 'The terms that govern your use of the Platinum sandbox platform.',
  alternates: { canonical: '/terms' },
};

export default function TermsPage() {
  return (
    <LegalShell
      path="/terms"
      title="Terms of Service"
      effective="December 14, 2026"
      intro="These Terms of Service (the “Terms”) form a binding agreement between you (or the organization you represent) and Kortix AI Corp (“Kortix”, “we”, “us”) and govern your access to and use of the Platinum platform at platinum.dev, including our API, SDKs, command-line interface, dashboard, and related services (collectively, the “Service”). By creating an account, generating an API key, or otherwise using the Service, you agree to these Terms. If you do not agree, do not use the Service."
    >
      <h2>1. The Service</h2>
      <p>
        Platinum provides on-demand, hardware-isolated compute sandboxes. Each sandbox is a
        dedicated virtual machine (a Cloud Hypervisor microVM running on the Linux KVM
        hypervisor), created, run, snapshotted, forked, and destroyed on your behalf. The
        Service also includes related features such as templates, persistent volumes, apps,
        preview URLs, file transfer, and the interfaces used to control them. We may add,
        change, or remove features over time.
      </p>

      <h2>2. Eligibility</h2>
      <p>
        You must be at least 18 years old and capable of forming a binding contract to use the
        Service. If you use the Service on behalf of an organization, you represent that you are
        authorized to bind that organization to these Terms, and “you” refers to that
        organization.
      </p>

      <h2>3. Accounts, Organizations & API Keys</h2>
      <p>
        Access to the Service is scoped to your organization. API keys (<strong>pt_live_…</strong>)
        authenticate requests on behalf of your organization and inherit its permissions. You are
        responsible for keeping your credentials confidential and for all activity that occurs
        under your account and keys. Notify us promptly at <a href="mailto:legal@kortix.com">legal@kortix.com</a> if
        you believe a key has been exposed. We may rotate, revoke, or rate-limit keys to protect
        the Service.
      </p>

      <h2>4. Your Content & Responsibility</h2>
      <p>
        “Your Content” means the code, data, files, container images, environment variables, and
        other materials you upload to, run in, or generate with the Service. You retain all
        rights to Your Content. You are solely responsible for Your Content and for everything
        that runs inside your sandboxes, including ensuring you have the rights and permissions
        necessary to use it and that it complies with these Terms and applicable law.
      </p>

      <h2>5. Acceptable & Prohibited Use</h2>
      <p>You may run legitimate development, testing, build, and workload tasks in your sandboxes. You may <strong>not</strong> use the Service to:</p>
      <ul>
        <li>violate any law or regulation, or infringe the intellectual-property, privacy, or other rights of others;</li>
        <li>attack, probe, scan, disrupt, or gain unauthorized access to any network, system, or service you are not authorized to test (you may perform security research within your own sandboxes, but not against third parties without authorization);</li>
        <li>distribute malware, spam, phishing, or other harmful or deceptive content to third parties;</li>
        <li>attempt to break, bypass, or interfere with the isolation between sandboxes, tenants, or the underlying hypervisor, hosts, or control plane, or to access data that is not yours;</li>
        <li>mine cryptocurrency, or run other disproportionate or abusive workloads, except where expressly permitted by your plan;</li>
        <li>overload, degrade, or deny service to the platform or other users, or circumvent usage limits, quotas, or billing;</li>
        <li>resell, sublicense, or provide the hosted Service to third parties except as expressly permitted; or</li>
        <li>process material that sexually exploits minors, or content that is unlawful, harassing, or abusive.</li>
      </ul>
      <p>We may investigate suspected violations and cooperate with law enforcement.</p>

      <h2>6. Fees, Billing & Usage</h2>
      <p>
        Unless a separate order with us says otherwise, paid use of the Service is billed on a
        usage basis (for example, by vCPU-second, GiB-second of memory, GB-hour of storage, and
        GiB of network egress) against prepaid credits. You buy credits in advance, and metered
        usage is deducted from your organization&apos;s balance. Our current rates are published
        at <a href="/docs/billing">platinum.dev/docs/billing</a>. Payments are processed by our
        payment provider. Prices may change with notice; changes are not retroactive to usage
        already billed. If you turn on automatic top-up, you authorize us to charge your saved
        payment method when your balance falls below the threshold you set, within the limits
        published in that documentation. You may turn automatic top-up off at any time. Refunds are
        handled on request: contact us at <a href="mailto:info@kortix.com">info@kortix.com</a>.
        Except where required by law, whether to grant a refund is at our discretion. You are
        responsible for applicable taxes.
      </p>

      <h2>7. Availability & Changes</h2>
      <p>
        The Service is provided on an “as available” basis. We do not guarantee uninterrupted or
        error-free operation and may perform maintenance, impose limits, or modify, deprecate, or
        discontinue features. Where we offer a service-level commitment, it will be stated
        separately; absent such a commitment, no uptime is guaranteed.
      </p>

      <h2>8. Fair Use, Suspension & Termination</h2>
      <p>
        We apply per-organization limits and fair-use protections to keep the platform stable, and
        may throttle or refuse requests that threaten it. We may suspend or terminate your access
        for violation of these Terms, non-payment, suspected abuse, or risk to the Service or
        others. You may stop using the Service at any time. On termination, your sandboxes,
        snapshots, volumes, and stored data may be deleted in accordance with our retention
        practices; fees already incurred remain payable.
      </p>

      <h2>9. Intellectual Property & Self-Hosting</h2>
      <p>
        As between you and us, we and our licensors own all rights in the Service, including its
        software, interfaces, and documentation. You grant us a limited, non-exclusive license to
        host, store, transmit, and process Your Content solely to operate, secure, and support the
        Service. If you self-host the Platinum software, the license that comes with that software
        governs that use. These Terms govern the hosted Service we operate at platinum.dev, not your
        own self-hosted deployment.
      </p>

      <h2>10. Your Name & Logo</h2>
      <p>
        If you use the Service on behalf of a company or other organization, you grant us a
        non-exclusive, royalty-free license to use its name and logo to identify it as a Platinum
        customer: on our website, in customer lists, in sales and marketing materials, and when we
        talk with prospective customers, partners, and investors. We will
        follow any reasonable trademark guidelines you give us, and all goodwill from that use
        belongs to you. We will not quote you, publish a case study about you, or say that you
        endorse Platinum without your prior written approval. You can opt out at any time by
        emailing <a href="mailto:legal@kortix.com">legal@kortix.com</a>. We will then stop new uses
        and, within 30 days, remove your name and logo from our website and the other materials we
        control. A separate written agreement with us that addresses publicity takes precedence over
        this section.
      </p>

      <h2>11. Third-Party Services & Content</h2>
      <p>
        The Service lets you pull container images, clone repositories, reach external networks,
        and integrate with third-party providers. Your use of any third-party service, image, or
        content is subject to that third party&apos;s terms, and we are not responsible for it. You are
        responsible for complying with the licenses and terms of anything you bring into your
        sandboxes.
      </p>

      <h2>12. Disclaimers</h2>
      <p>
        THE SERVICE IS PROVIDED “AS IS” AND “AS AVAILABLE” WITHOUT WARRANTIES OF ANY KIND, WHETHER
        EXPRESS, IMPLIED, OR STATUTORY, INCLUDING ANY IMPLIED WARRANTIES OF MERCHANTABILITY, FITNESS
        FOR A PARTICULAR PURPOSE, TITLE, AND NON-INFRINGEMENT. We do not warrant that the Service
        will be secure, uninterrupted, or free of loss, corruption, or errors. You are responsible
        for maintaining backups of Your Content.
      </p>

      <h2>13. Limitation of Liability</h2>
      <p>
        TO THE MAXIMUM EXTENT PERMITTED BY LAW, IN NO EVENT WILL KORTIX OR ITS AFFILIATES,
        OFFICERS, EMPLOYEES, OR SUPPLIERS BE LIABLE FOR ANY INDIRECT, INCIDENTAL, SPECIAL,
        CONSEQUENTIAL, OR PUNITIVE DAMAGES, OR FOR ANY LOSS OF PROFITS, REVENUE, DATA, OR GOODWILL,
        ARISING OUT OF OR RELATED TO THE SERVICE. OUR TOTAL LIABILITY FOR ANY CLAIM WILL NOT EXCEED
        THE GREATER OF THE AMOUNTS YOU PAID US FOR THE SERVICE IN THE TWELVE MONTHS BEFORE THE EVENT
        GIVING RISE TO THE CLAIM, OR ONE HUNDRED U.S. DOLLARS ($100).
      </p>

      <h2>14. Indemnification</h2>
      <p>
        You will defend, indemnify, and hold harmless Kortix and its affiliates from and against
        any claims, damages, liabilities, and expenses (including reasonable legal fees) arising
        out of Your Content, your use of the Service, or your breach of these Terms or of
        applicable law.
      </p>

      <h2>15. Export Controls & Sanctions</h2>
      <p>
        You represent that you are not located in, and will not use the Service from, a country or
        region subject to comprehensive U.S. embargoes, and that you are not a party restricted
        under applicable export-control or sanctions laws. You will comply with all such laws in
        your use of the Service.
      </p>

      <h2>16. Dispute Resolution & Arbitration</h2>
      <p>
        Please contact us first at <a href="mailto:legal@kortix.com">legal@kortix.com</a> so we can try to
        resolve any dispute informally; the parties will negotiate in good faith for at least 60
        days before formal proceedings. Except where prohibited by law, any dispute that is not
        resolved will be settled by <strong>binding arbitration</strong> on an individual basis under the Federal
        Arbitration Act; <strong>you and we waive any right to a jury trial or to participate in a class
        action</strong>. Either party may bring an individual claim in small-claims court where eligible.
      </p>

      <h2>17. Governing Law</h2>
      <p>
        These Terms are governed by the laws of the State of Delaware, without regard to its
        conflict-of-laws rules, and by the Federal Arbitration Act with respect to arbitration.
      </p>

      <h2>18. Changes to These Terms</h2>
      <p>
        We may update these Terms from time to time. If we make material changes, we will update
        the “Effective” date above and, where appropriate, provide additional notice. Your
        continued use of the Service after changes take effect constitutes acceptance of the
        updated Terms.
      </p>

      <h2>19. Contact</h2>
      <p>
        Kortix AI Corp, 701 Tillery Street, Unit 12-2521, Austin, Texas 78702, United States.
        General: <a href="mailto:info@kortix.com">info@kortix.com</a> · Legal:{' '}
        <a href="mailto:legal@kortix.com">legal@kortix.com</a>.
      </p>
    </LegalShell>
  );
}
