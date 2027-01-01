'use client';

// "Let your agent do it": the sentence, shown as text (an agent reading the page sees it without JavaScript), and a
// button that copies it.

import { useState } from 'react';

export default function CopyAgentPrompt({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="pt-dp-prompt">
      <code>{text}</code>
      <button type="button" className="pt-btn-secondary"
        onClick={() => navigator.clipboard?.writeText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 2000); }, () => {})}>
        {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  );
}
