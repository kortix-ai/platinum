import type { Metadata } from 'next';
import { LegalShell } from '../_legal/legal-shell';
import {
  DPA_SIGN_URL,
  LEGAL_EMAIL,
  SUBPROCESSORS_CORE,
  SUBPROCESSORS_OPTIONAL,
  SUBPROCESSORS_UPDATED,
  formatLegalDate,
  subprocessorEffectiveDate,
  type Subprocessor,
} from '@/lib/legal';

export const metadata: Metadata = {
  title: 'Subprocessors',   // layout.tsx template: "Subprocessors — Platinum"
  description: 'The third parties that process customer personal data for Platinum.',
  alternates: { canonical: '/subprocessors' },
};

function Rows({ rows }: { rows: readonly Subprocessor[] }) {
  return (
    <div className="lg-table">
      <table>
        <thead>
          <tr><th scope="col">Subprocessor</th><th scope="col">Purpose</th><th scope="col">Location</th></tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const from = subprocessorEffectiveDate(row);
            return (
              <tr key={`${row.name}-${row.purpose}`}>
                <th scope="row">{row.name}</th>
                <td>{row.purpose}</td>
                <td>{row.location}{from && <span className="lg-from">From {formatLegalDate(from)}</span>}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export default function SubprocessorsPage() {
  return (
    <LegalShell
      path="/subprocessors"
      title="Subprocessors"
      effective={formatLegalDate(SUBPROCESSORS_UPDATED)}
      intro="Kortix AI Corp engages the third parties below to process customer personal data when it provides the Platinum platform at platinum.dev. Each is bound by written data protection terms no less protective than our Data Processing Addendum."
    >
      <p>
        We give at least 30 days’ notice before a new subprocessor processes customer personal data. The new row shows
        the date it takes effect, and customers who signed our Data Processing Addendum also get the notice by email.
        To object, or to get notices on another address, email <a href={`mailto:${LEGAL_EMAIL}`}>{LEGAL_EMAIL}</a>.
      </p>
      <p>
        {DPA_SIGN_URL
          ? <>Owners and admins can <a href={DPA_SIGN_URL} target="_blank" rel="noopener noreferrer">sign the Data Processing Addendum</a> online, or from Organization settings in the dashboard.</>
          : <>To sign our Data Processing Addendum, email <a href={`mailto:${LEGAL_EMAIL}`}>{LEGAL_EMAIL}</a>.</>}
        {' '}Our <a href="/privacy">privacy policy</a> describes how we handle personal information.
      </p>

      <h2>Core infrastructure and services</h2>
      <Rows rows={SUBPROCESSORS_CORE} />

      <h2>Used only when you enable a feature</h2>
      <Rows rows={SUBPROCESSORS_OPTIONAL} />

      <p>
        Services you reach with your own account or API key, and websites and apps your sandboxes and browsers
        connect to at your direction, act on your behalf. They are not Kortix subprocessors; their own terms apply.
      </p>
    </LegalShell>
  );
}
