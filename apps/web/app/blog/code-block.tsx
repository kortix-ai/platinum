'use client';

// A post's fenced code block: the Shiki <pre> the build produced, in one hairline frame with its language and a
// Copy button on a bar above it (the docs' blocks carry a copy button too). The bar keeps the button off the
// first line of code, which a floating button would cover on a phone.
import { useRef, useState, type ComponentProps } from 'react';

export function CodeBlock({ icon: _icon, ...props }: ComponentProps<'pre'> & { icon?: unknown }) {
  // `icon` is the SVG markup Fumadocs' code transformer attaches for its own CodeBlock; it is no <pre> attribute.
  const ref = useRef<HTMLPreElement>(null);
  const [copied, setCopied] = useState(false);
  const lang = (props as Record<string, unknown>)['data-language'];
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(ref.current?.innerText ?? '');
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch { /* clipboard blocked: nothing to do */ }
  };
  return (
    <div className="pt-blog-code">
      <div className="pt-blog-code-bar">
        <span className="pt-blog-code-lang">{typeof lang === 'string' ? lang : ''}</span>
        <button type="button" className="pt-copy-btn" data-copied={copied} onClick={copy} aria-label="Copy code">
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre ref={ref} {...props} />
    </div>
  );
}
