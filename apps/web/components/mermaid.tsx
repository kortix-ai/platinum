'use client';

// Renders ```mermaid fences (converted to <Mermaid chart> by remarkMdxMermaid).
// mermaid is imported lazily so it never lands in the shared docs bundle, and
// re-renders on theme change so diagrams match the platinum light/dark finish.
import { useEffect, useId, useState } from 'react';
import { useTheme } from 'next-themes';

/** Edge label chip in the dark theme: --color-fd-border of the night tokens (docs.css), hsl(240 6% 15%). */
const DARK_EDGE_LABEL_BG = '#242429';

export function Mermaid({ chart }: { chart: string }) {
  const id = useId();
  const [svg, setSvg] = useState('');
  const { resolvedTheme } = useTheme();

  useEffect(() => {
    let active = true;
    void (async () => {
      const { default: mermaid } = await import('mermaid');
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        fontFamily: 'inherit',
        theme: resolvedTheme === 'dark' ? 'dark' : 'neutral',
        // mermaid's dark theme puts its #ccc edge labels on #585858, 4.43:1, under WCAG AA (axe on prod
        // /docs/self-hosting/architecture, 2026-11-15). The chip takes the docs' dark border tone instead.
        ...(resolvedTheme === 'dark' ? { themeVariables: { edgeLabelBackground: DARK_EDGE_LABEL_BG } } : {}),
      });
      const rendered = await mermaid.render(
        id.replaceAll(':', ''),
        chart.replaceAll('\\n', '\n'),
      );
      if (active) setSvg(rendered.svg);
    })();
    return () => {
      active = false;
    };
  }, [chart, id, resolvedTheme]);

  return <div className="pt-mermaid" dangerouslySetInnerHTML={{ __html: svg }} />;
}
