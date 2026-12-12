// /changelog: what shipped on Platinum, newest week first. The entries are lib/changelog.ts (a typed list: date,
// kind, area, title, body, PRs, docs link), each one merged, promoted to prod and visible to users. A week is a row:
// its dates in a rail on the left, its changes on the right, the new before the improved before the fixed.
import '../_landing/landing.css';
import './changelog.css';
import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { SiteShell } from '../_site/site-chrome';
import Row from '../_landing/row';
import CtaRow from '../_landing/cta-row';
import { changesByWeek, weekLabel, type Change } from '@/lib/changelog';
import { formatDate } from '@/lib/blog';

export const metadata: Metadata = {
  title: 'Changelog',   // layout.tsx template: "Changelog — Platinum"
  description: 'What shipped on Platinum, week by week: new features, improvements and fixes, each live in production.',
  alternates: { canonical: '/changelog' },
};

/** Text with `backticks` as inline code. */
function Inline({ text }: { text: string }) {
  const parts: ReactNode[] = text.split('`').map((t, i) => (i % 2 ? <code key={i}>{t}</code> : t));
  return <>{parts}</>;
}

function Entry({ c }: { c: Change }) {
  return (
    <li className="pt-cl-item">
      <p className="pt-cl-tags">
        <span className="pt-cl-kind" data-kind={c.kind}>{c.kind}</span>
        <span>{c.area}</span>
      </p>
      <h3>{c.link ? <a href={c.link.href} className="pt-cl-title"><Inline text={c.title} /></a> : <Inline text={c.title} />}</h3>
      <p className="pt-cl-body"><Inline text={c.body} /></p>
      <p className="pt-cl-foot tabular-nums">
        <time dateTime={c.date}>{formatDate(c.date)}</time>
        <span>{c.prs.map((n) => `#${n}`).join(', ')}</span>
      </p>
    </li>
  );
}

export default function ChangelogPage() {
  const weeks = changesByWeek();
  return (
    <SiteShell current="changelog" grid>
      <Row>
        <div className="pt-cl-head">
          <span className="pt-eyebrow">Changelog</span>
          <h1 className="pt-section-h">What <strong>shipped.</strong></h1>
          <p className="pt-cl-lead">
            Changes to Platinum, newest first. Each one is live in production; the numbers are the pull requests it came from.
          </p>
        </div>
      </Row>
      {weeks.map(({ week, changes }) => (
        <Row key={week}>
          <section id={`week-${week}`} className="pt-cl-week" aria-labelledby={`week-${week}-h`}>
            <div className="pt-cl-when">
              <h2 id={`week-${week}-h`} className="tabular-nums">
                <a href={`#week-${week}`} className="hit-area-y-3">{weekLabel(week)}</a>
              </h2>
              <p className="tabular-nums">{changes.length} change{changes.length === 1 ? '' : 's'}</p>
            </div>
            <ol className="pt-cl-list">
              {changes.map((c) => <Entry key={`${c.date}-${c.prs[0]}`} c={c} />)}
            </ol>
          </section>
        </Row>
      ))}
      <CtaRow
        eyebrow="Get started"
        title={<>Try what <strong>shipped this week.</strong></>}
        lead="Every change above is live. Create a sandbox and pay only for the seconds it runs."
        primary={{ label: 'Start building', href: '/dashboard?ref=changelog' }}
        secondary={{ label: 'Read the docs', href: '/docs' }}
      />
    </SiteShell>
  );
}
