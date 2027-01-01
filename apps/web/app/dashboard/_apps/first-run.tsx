'use client';

// Apps with nothing in it yet: the three ways to a first app, none of them hidden behind another. A repository or an
// image goes through New app; a folder goes through the CLI; a coding agent gets a prompt that does the CLI's steps.

import { useState } from 'react';
import { Check, Copy, Robot, TerminalWindow } from '@phosphor-icons/react';
import { GithubMark } from '@/components/github-mark';
import { Button } from '@/components/ui/button';
import { appsAgentPrompt, appsHref, CLI_STEPS } from '@/lib/apps';
import { LinkButton, useApps } from './parts';

/** Copies, and says so on itself for a moment. */
function useCopy(): [string, (text: string, key: string) => void] {
  const { ui } = useApps();
  const [done, setDone] = useState('');
  return [done, (text, key) => {
    navigator.clipboard.writeText(text).then(() => { setDone(key); setTimeout(() => setDone((d) => (d === key ? '' : d)), 1800); },
      () => ui.toast.error('Could not copy. Allow clipboard access for this site and try again.'));
  }];
}

export function FirstRun({ login }: { login: string }) {
  const [copied, copy] = useCopy();
  const steps = CLI_STEPS(login);
  return (
    <section className="ap-first" aria-labelledby="ap-first-h">
      <h2 id="ap-first-h" className="ap-h1">Deploy your first app</h2>
      <p className="ap-sub">Give us your code and get a permanent URL that stays up.</p>
      <ul className="ap-ways">
        <li className="ap-way">
          <GithubMark size={20} />
          <div className="ap-way-main"><h3 className="ap-h">From GitHub</h3><p className="ap-sub">Pick a repository or a Docker image.</p></div>
          <LinkButton variant="accent" href={appsHref({ page: 'new' })}>Choose a source</LinkButton>
        </li>
        <li className="ap-way">
          <TerminalWindow size={20} aria-hidden />
          <div className="ap-way-main">
            <h3 className="ap-h">From your terminal</h3><p className="ap-sub">Run these in a folder with a Dockerfile.</p>
            <ol className="ap-cmds">
              {steps.map((s) => (
                <li key={s}><code>{s}</code>
                  <Button variant="ghost" size="sm" icon aria-label={`Copy: ${s}`} onClick={() => copy(s, s)}>{copied === s ? <Check aria-hidden /> : <Copy aria-hidden />}</Button></li>
              ))}
            </ol>
          </div>
        </li>
        <li className="ap-way">
          <Robot size={20} aria-hidden />
          <div className="ap-way-main"><h3 className="ap-h">With your coding agent</h3><p className="ap-sub">It writes the Dockerfile and deploys for you.</p></div>
          <Button onClick={() => copy(appsAgentPrompt(login), 'prompt')}>{copied === 'prompt' ? <Check aria-hidden /> : <Copy aria-hidden />}{copied === 'prompt' ? 'Copied' : 'Copy prompt'}</Button>
        </li>
      </ul>
      <span className="sr-only" aria-live="polite">{copied ? 'Copied' : ''}</span>
    </section>
  );
}
