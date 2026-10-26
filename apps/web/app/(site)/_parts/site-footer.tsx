// The site's link footer, shared by the homepage and the log. `base` prefixes
// the product anchors: '' on the homepage itself, '/' elsewhere.

import { ContactButton } from './contact';

export default function SiteFooter({ base = '/' }: { base?: string }) {
  const cols = [
    { h: 'Products', l: [['Sandboxes', `${base}#sandboxes`], ['Volumes', `${base}#volumes`], ['Inference', `${base}#inference`], ['Agent swarms', `${base}#swarms`], ['Pricing', `${base}#pricing`]] },
    { h: 'Developers', l: [['Docs', '/docs'], ['CLI', '/docs/cli'], ['API reference', '/docs/api'], ['Log', '/blog']] },
    { h: 'Company', l: [['Brand', '/brand'], ['Supply', '/brand/supply'], ['Privacy', '/privacy'], ['Terms', '/terms']] },
  ];
  return (
    <footer className="fl-foot">
      <div className="fl-wrap">
        <div className="fl-foot-grid">
          <div className="fl-foot-brand"><p>The AI agent cloud.</p></div>
          {cols.map((c) => (
            <div key={c.h} className="fl-foot-col">
              <div className="h">{c.h}</div>
              {c.l.map(([t, href]) => <a key={t} href={href}>{t}</a>)}
              {c.h === 'Company' && <ContactButton className="fl-foot-btn">Contact</ContactButton>}
            </div>
          ))}
        </div>
      </div>
    </footer>
  );
}
