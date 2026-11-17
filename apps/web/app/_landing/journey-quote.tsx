'use client';

// A short product line, bottom-right of the journey, inline with the Get
// Started CTA. One line per scene — each ties that scene's real physics to the
// product (hardware-isolated compute units in KVM microVMs). Cross-fades on
// band change: opacity dips to 0 at each boundary, the text swaps while
// invisible, then fades back in — never a pop. The first line is shown solid
// on load (no scroll needed). The final Planck band has TWO lines: the foam
// phase, then the cube-resolve (end) phase.

import { useEffect, useRef } from 'react';
import { subscribeProgress } from './journey-store';
import { LINES, lineAt } from './journey/bands';   // shared with /design-system's 3D section

const smoothstep = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

export default function JourneyQuote() {
  const ref = useRef<HTMLDivElement | null>(null);
  const shown = useRef(-1);

  useEffect(() => {
    return subscribeProgress((p) => {
      const el = ref.current;
      if (!el) return;
      const seg = Math.min(p, 0.999999) * 6;
      const i = Math.min(5, Math.floor(seg));
      const f = seg - i;

      // which line: last band splits into foam (5) → cube (6) at f≈0.55
      const idx = lineAt(p);

      // fade in over band start; fade out before next band. The very first
      // line is shown solid on load (no intro fade, no scroll needed). The
      // last line holds solid to the very end.
      const fadeIn = i === 0 ? 1 : smoothstep(0.0, 0.14, f);
      let fadeOut = 1;
      if (i < 5) fadeOut = 1 - smoothstep(0.86, 1.0, f);
      else fadeOut = 1 - smoothstep(0.48, 0.55, f) * (idx === 5 ? 1 : 0); // foam→cube swap dip
      const op = fadeIn * fadeOut;

      // Swap the text when it's wrong for the current band. Normally that
      // happens while invisible (op<0.08) so it's seamless. But on a FAST
      // scroll the opacity dip at the boundary is skipped — so if we've landed
      // mid-band still showing the wrong line (op high), force the swap too
      // (a tiny pop beats keeping the wrong copy). First paint always sets it.
      if (shown.current !== idx && (op < 0.08 || op > 0.4 || shown.current === -1)) {
        shown.current = idx;
        el.textContent = LINES[idx];
      }
      el.style.opacity = String(op);
      el.style.transform = `translateY(${(1 - op) * 4}px)`;
    });
  }, []);

  return <div ref={ref} className="pt-quote" aria-hidden>{LINES[0]}</div>;
}
