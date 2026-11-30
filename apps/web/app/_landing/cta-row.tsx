// The call to action at the foot of a page: the landing's own CTA row (the shader waves across the whole row,
// gutters included, with a soft veil behind the copy), used on the landing, the blog and the changelog. Only the
// words and the buttons change from page to page; the shader and the layout stay the same.
import type { ReactNode } from 'react';
import Row from './row';
import { ShaderWavesMount } from './cube-field-mount';

export type CtaButton = { label: string; href: string };

export default function CtaRow({ eyebrow, title, lead, primary, secondary, id }: {
  eyebrow: string;
  /** The heading, muted, with its key words in <strong>. */
  title: ReactNode;
  lead: string;
  primary: CtaButton;
  secondary: CtaButton;
  id?: string;
}) {
  return (
    <Row id={id} className="pl-row-wave" overlay={<ShaderWavesMount />}>
      <div className="pl-cta">
        <span className="pt-eyebrow">{eyebrow}</span>
        <h2 className="pt-section-h">{title}</h2>
        <p>{lead}</p>
        <div className="pl-cta-btns">
          <a href={primary.href} className="pt-btn-primary pl-btn">{primary.label}</a>
          <a href={secondary.href} className="pt-btn-secondary pl-btn">{secondary.label}</a>
        </div>
      </div>
    </Row>
  );
}
