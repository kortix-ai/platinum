'use client';

// One product view as an image. Photo views and studio flats are framed as
// product shots on the shared studio sweep (frame.ts) at the house scale;
// a detail view zooms into the raw composed photo; a print file sits flat on
// its own dark ground. Everything renders in the browser once and is cached
// by product + view.

import { useEffect, useState } from 'react';
import { composeMockup } from './mockup-engine';
import { printCanvas } from './prints';
import { frameFlat, framePhoto, isStudioBlank } from './frame';
import { STUDIO, bySlug, type Product, type View } from './products';

/** The ground a view shows while it renders, matched to the finished shot. */
export const SWEEP_BG = 'linear-gradient(180deg, #eaeae8 0%, #e0e0dd 60%, #d6d6d3 100%)';

type Shot = { url: string; kind: 'framed' | 'raw' | 'print' };

function useShot(p: Product, v: View | undefined): Shot | null {
  const [shot, setShot] = useState<Shot | null>(null);
  useEffect(() => {
    let live = true;
    if (!v) return;
    const key = `${p.slug}:${v.id}`;
    let job: Promise<Shot | null>;
    if ('photo' in v) {
      const photo = v.photo;
      job = isStudioBlank(photo.src)
        ? composeMockup(key, photo).then((u) => framePhoto(key, u, photo.src)).then((url) => ({ url, kind: 'framed' as const }))
        : composeMockup(key, photo).then((url) => ({ url, kind: 'raw' as const }));
    } else if ('flat' in v) {
      job = v.bg === STUDIO
        ? printCanvas(v.flat, 2).then((c) => frameFlat(key, c)).then((url) => ({ url, kind: 'framed' as const }))
        : printCanvas(v.flat, 2).then((c) => ({ url: c.toDataURL('image/png'), kind: 'print' as const }));
    } else {
      const of = p.views.find((x) => x.id === v.detail.of);
      job = !of ? Promise.resolve(null)
        : 'photo' in of ? composeMockup(`${p.slug}:${of.id}`, of.photo).then((url) => ({ url, kind: 'raw' as const }))
          : 'flat' in of ? printCanvas(of.flat, 2).then((c) => ({ url: c.toDataURL('image/png'), kind: 'raw' as const }))
            : Promise.resolve(null);
    }
    job.then((s) => { if (live) setShot(s); }).catch((e) => console.error('[supply] view render failed', p.slug, v.id, e));
    return () => { live = false; };
  }, [p, v]);
  return shot;
}

/** Takes a slug, not a product: products carry functions, which can't cross
 *  from a server component into this client one. */
export function ProductImage({ slug, viewId, priority }: { slug: string; viewId: string; priority?: boolean }) {
  const p = bySlug(slug)!;
  const v = p.views.find((x) => x.id === viewId) ?? p.views[0];
  const shot = useShot(p, v);
  const box: React.CSSProperties = { position: 'absolute', inset: 0, overflow: 'hidden' };
  const darkGround = 'flat' in v && v.bg !== STUDIO ? v.bg : null;
  if (!shot) return <div style={{ ...box, background: darkGround ?? SWEEP_BG }} className="pv-loading" aria-hidden />;

  const alt = `${p.name}, ${v.label}`;
  const loading = priority ? 'eager' : 'lazy';
  if (shot.kind === 'print') {
    return (
      <div style={{ ...box, background: darkGround ?? '#1b1b1d', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '9%' }}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={shot.url} alt={alt} loading={loading} style={{ maxWidth: '100%', maxHeight: '100%' }} />
      </div>
    );
  }
  const d = 'detail' in v ? v.detail : null;
  return (
    <div style={{ ...box, background: SWEEP_BG }}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={shot.url}
        alt={alt}
        loading={loading}
        style={{
          width: '100%', height: '100%', objectFit: 'cover', display: 'block',
          // scale about the detail point, then slide that point to the centre
          transformOrigin: d ? `${d.cx * 100}% ${d.cy * 100}%` : undefined,
          transform: d ? `translate(${(0.5 - d.cx) * 100}%, ${(0.5 - d.cy) * 100}%) scale(${d.zoom})` : undefined,
        }}
      />
    </div>
  );
}
