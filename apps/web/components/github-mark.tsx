// The GitHub mark itself (the Invertocat), drawn in the text colour: every GitHub icon in the app uses this one, the
// same mark the New app panel shows. A CSS mask over currentColor, so it follows hover, dark mode and button tones.

import type { CSSProperties } from 'react';

const SRC = 'url(https://cdn.simpleicons.org/github)';

export function GithubMark({ size = 16, className }: { size?: number; className?: string }) {
  const style: CSSProperties = {
    display: 'inline-block', flex: 'none', width: size, height: size, backgroundColor: 'currentColor',
    WebkitMask: `${SRC} center / contain no-repeat`, mask: `${SRC} center / contain no-repeat`,
  };
  return <span aria-hidden className={className} style={style} />;
}
