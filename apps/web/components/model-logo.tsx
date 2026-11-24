// The maker's logo beside an inference model's name (the dashboard's Inference
// tab), and the "Internal" badge on a model only granted orgs see. Which maker
// a model has: lib/model-makers.ts. The logos are this origin's own files
// (public/model-logos/), never a third-party URL.
import type { CSSProperties } from 'react';
import { KortixHula } from './kortix-hula';
import { makerLogoUrl, modelMaker, modelMonogram } from '@/lib/model-makers';

export type ModelLike = { id?: string | null; name?: string | null; private?: boolean | null };

export function ModelLogo({ model, size = 20, className = '' }: { model: ModelLike; size?: number; className?: string }) {
  const maker = modelMaker(model);
  const url = makerLogoUrl(maker);
  const box: CSSProperties = { width: size, height: size };
  const cls = (extra = '') => ['pt-model-logo', extra, className].filter(Boolean).join(' ');
  // Decorative: the name beside it is the text. The maker shows on hover.
  const common = { title: maker?.label, 'aria-hidden': true as const, 'data-model-logo': maker?.key ?? 'none' };
  if (maker?.animated) {
    return <KortixHula {...common} size={size} data-logo-kind="animated" className={cls()} />;
  }
  if (url && maker?.mono) {
    return <span {...common} data-logo-kind="mono" className={cls('pt-model-logo-mono')}
      style={{ ...box, WebkitMaskImage: `url(${url})`, maskImage: `url(${url})` }} />;
  }
  if (url) {
    // A static file from this origin at a fixed size: next/image would add nothing.
    // eslint-disable-next-line @next/next/no-img-element
    return <img {...common} data-logo-kind="svg" src={url} alt="" width={size} height={size} decoding="async"
      className={cls()} style={box} />;
  }
  return <span {...common} data-logo-kind="monogram" className={cls('pt-model-monogram')}
    style={{ ...box, fontSize: Math.max(9, Math.round(size * 0.5)) }}>{modelMonogram(model, maker)}</span>;
}

export const INTERNAL_TITLE = 'Internal: listed only for the organizations it was granted to';

export function InternalBadge() {
  return <span className="pt-model-internal" title={INTERNAL_TITLE}>Internal</span>;
}

/** Logo, name and, for a private model, the Internal badge, on one line: the model pickers' options and the selected model. */
export function ModelLabel({ model, size = 18 }: { model: ModelLike; size?: number }) {
  return (
    <span className="pt-model-label">
      <ModelLogo model={model} size={size} />
      <span className="pt-model-label-name">{model.name || model.id}</span>
      {model.private ? <InternalBadge /> : null}
    </span>
  );
}
