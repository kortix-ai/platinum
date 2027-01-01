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

// A new row's "From <date>" line must disappear once the date passes, not at the next deploy.
export const revalidate = 86400;

// Explicit roles: under 640px legal.css lays the rows out as blocks, and display:block drops table semantics in WebKit.
function Rows({ id, title, rows }: { id: string; title: string; rows: readonly Subprocessor[] }) {
  return (
    <>
      <h2 id={id}>{title}</h2>
      <div className="lg-table">
        <table role="table" aria-labelledby={id}>
          <thead role="rowgroup">
            <tr role="row">
              <th role="columnheader" scope="col">Subprocessor</th>
              <th role="columnheader" scope="col">Purpose</th>
              <th role="columnheader" scope="col">Location</th>
            </tr>
          </thead>
          <tbody role="rowgroup">
            {rows.map((row) => {
              const from = subprocessorEffectiveDate(row);
              return (
                <tr role="row" key={`${row.name}-${row.purpose}`}>
                  <th role="rowheader" scope="row">{row.name}</th>
                  <td role="cell">{row.purpose}</td>
                  <td role="cell">{row.location}{from && <span className="lg-from">From {formatLegalDate(from)}</span>}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}

export default function SubprocessorsPage() {
  return (
    <LegalShell
      path="/subprocessors"
      title="Subprocessors"
      effective={formatLegalDate(SUBPROCESSORS_UPDATED)}
      intro="Kortix AI Corp engages the third parties below to process customer personal data when it provides the Platinum platform at platinum.dev. Our Data Processing Addendum requires Kortix to bind each of them to equivalent data protection terms."
    >
      <p>
        We give at least 30 days’ notice before a new subprocessor processes customer personal data. The new row shows
        the date it takes effect, and customers who signed our Data Processing Addendum also get the notice by email.
        To object, or to get notices on another address, email <a href={`mailto:${LEGAL_EMAIL}`}>{LEGAL_EMAIL}</a>.
      </p>
      <p className="lg-dpa">
        {DPA_SIGN_URL
          ? <>Owners and admins can <a href={DPA_SIGN_URL} target="_blank" rel="noopener noreferrer" aria-label="Sign the Data Processing Addendum (opens in a new tab)">sign the Data Processing Addendum</a> online, or from Organization settings in the dashboard.</>
          : <>To request our Data Processing Addendum, email <a href={`mailto:${LEGAL_EMAIL}`}>{LEGAL_EMAIL}</a>.</>}
        {' '}Our <a href="/privacy">privacy policy</a> describes how we handle personal information.
      </p>

      <Rows id="core" title="Core infrastructure and services" rows={SUBPROCESSORS_CORE} />
      <Rows id="optional" title="Used only for some organizations or features" rows={SUBPROCESSORS_OPTIONAL} />

      <p>
        Services you reach with your own account or API key, and websites and apps your sandboxes and browsers
        connect to at your direction, act on your behalf. They are not Kortix subprocessors; their own terms apply.
      </p>
    </LegalShell>
  );
}
