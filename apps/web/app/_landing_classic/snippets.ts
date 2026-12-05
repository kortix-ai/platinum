// The install snippets, as plain source strings — highlighted server-side by
// highlight.ts, displayed by install-code.tsx. CLI commands stay verbatim from
// docs/cli.md; no invented output.

import type { SnippetLang } from './highlight';

export type Tab = 'cli' | 'ts' | 'py';

export const SNIPPETS: Record<Tab, { lang: SnippetLang; code: string }> = {
  cli: {
    lang: 'bash',
    code: 'npm install -g @platinum-dev/cli\npt init\npt sandbox create -t pt-base',
  },
  // TS/PY show the core mechanism: any Docker image → built template →
  // sandbox. API verbatim from docs/declarative-builder.md (fromImage /
  // pipInstall / build — TS takes an options object, PY name positionally).
  ts: {
    lang: 'typescript',
    code: [
      '// npm i @platinum-dev/sdk',
      'import { Platinum, Template } from "@platinum-dev/sdk";',
      'const dn = new Platinum({ token: process.env.PT_TOKEN });',
      '',
      '// any Docker image → bootable microVM template',
      'await Template.fromImage("python:3.13-slim")',
      '  .pipInstall(["pandas"])',
      '  .build(dn, { name: "py-data" });',
      '',
      'const sbx = await dn.sandboxes.create({ template: "py-data" });',
    ].join('\n'),
  },
  py: {
    lang: 'python',
    code: [
      '# pip install platinum-sdk',
      'from platinum import Platinum, Template',
      'dn = Platinum()  # PT_TOKEN / PT_API_URL from env',
      '',
      '# any Docker image → bootable microVM template',
      '(Template.from_image("python:3.13-slim")',
      '    .pip_install(["pandas"])',
      '    .build(dn, "py-data"))',
      '',
      'sbx = dn.sandboxes.create(template="py-data", wait_for_running=True)',
    ].join('\n'),
  },
};

// What the copy button actually copies — the bootstrap payload, not the
// showcase text. cli: install only (pt init is interactive, pasting the whole
// block would feed the next line into its prompt).
export const COPY: Record<Tab, string> = {
  cli: 'npm install -g @platinum-dev/cli',
  ts: 'npm i @platinum-dev/sdk',
  py: 'pip install platinum-sdk',
};
