// The dashboard's getting-started guide (lib/agent-guide.ts): what the prompt says and when the guide opens.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { apiUrlForHost, buildAgentPrompt, guideOpensOnLoad, guideProducts } from '../lib/agent-guide';

const DOCS = join(import.meta.dirname, '../../../docs');
const ALL = { browsersEnabled: true, volumes: true, runnersEnabled: true, namedInferenceEnabled: true };

test('the prompt carries no key: the agent logs in through the browser', () => {
  const p = buildAgentPrompt({ features: ALL });
  assert.doesNotMatch(p, /pt_(live|test)_/);
  assert.doesNotMatch(p, /PLATINUM_API_KEY=/);
  assert.match(p, /^2\. Log in:\n {3}pt login$/m);
  assert.match(p, /Never ask me to paste an API key into this chat/);
});

test('every pt command in the prompt is one docs/cli.md documents', () => {
  const cli = readFileSync(join(DOCS, 'cli.md'), 'utf8');
  const p = buildAgentPrompt({ features: ALL, orgSlug: 'acme', orgCount: 2 });
  const used = [...p.matchAll(/\bpt ((?:sandbox |mcp )?[a-z]+)/g)].map((m) => m[1]);
  assert.ok(used.length >= 5, used.join(','));
  for (const c of used) assert.ok(cli.includes(`pt ${c}`), `docs/cli.md has no "pt ${c}"`);
  assert.ok(cli.includes('npm install -g @platinum-dev/cli'));
  for (const flag of ['--org', '-q']) assert.ok(cli.includes(flag), flag);
});

test('the prompt names only what this organization can use, each with a docs page', () => {
  const none = buildAgentPrompt({ features: { namedInferenceEnabled: false } });
  assert.match(none, /^- Sandboxes: /m);
  assert.match(none, /^- Templates: /m);
  for (const off of ['Browsers', 'Volumes', 'Runners', 'AI Gateway']) assert.doesNotMatch(none, new RegExp(`^- ${off}:`, 'm'));
  assert.deepEqual(guideProducts(ALL).map((p) => p.label), ['Sandboxes', 'Browsers', 'Volumes', 'Templates', 'AI Gateway', 'Runners']);
  for (const p of guideProducts(ALL)) assert.ok(existsSync(join(DOCS, `${p.doc.replace('/docs/', '')}.md`)), p.doc);
});

test('--org only when the person has more than one organization', () => {
  assert.match(buildAgentPrompt({ features: ALL, orgSlug: 'acme', orgCount: 1 }), /^ {3}pt login$/m);
  assert.match(buildAgentPrompt({ features: ALL, orgSlug: 'acme', orgCount: 3 }), /^ {3}pt login --org acme$/m);
});

test('a lane other than production points the CLI at its own API', () => {
  assert.equal(apiUrlForHost('www.platinum.dev'), null);
  assert.equal(apiUrlForHost('platinum.dev'), null);
  assert.equal(apiUrlForHost('dev.platinum.dev'), 'https://api-dev.platinum.dev');
  assert.equal(apiUrlForHost('staging.platinum.dev'), 'https://api-staging.platinum.dev');
  const p = buildAgentPrompt({ features: ALL, apiUrl: 'https://api-dev.platinum.dev' });
  assert.match(p, /^ {3}export PLATINUM_API_URL=https:\/\/api-dev\.platinum\.dev\n {3}pt login$/m);
});

test('it opens by itself only for someone with no key who has not hidden it; ?new and ⌘K always open it', () => {
  assert.equal(guideOpensOnLoad({ summoned: false, hidden: false, keyCount: 0 }), true);
  assert.equal(guideOpensOnLoad({ summoned: false, hidden: false, keyCount: 1 }), false);
  assert.equal(guideOpensOnLoad({ summoned: false, hidden: false, keyCount: null }), false);   // the key list failed
  assert.equal(guideOpensOnLoad({ summoned: false, hidden: true, keyCount: 0 }), false);
  assert.equal(guideOpensOnLoad({ summoned: true, hidden: true, keyCount: 4 }), true);
});
