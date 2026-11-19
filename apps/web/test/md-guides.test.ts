// /md/<guide> (the "Copy for LLM" and "Open in Claude / ChatGPT" source). On prod 2026-11-16 every guide came back
// as its 3-line header (/md/billing: 136 bytes): the route rendered at request time on Vercel, where the .md file
// getText('raw') reads does not exist, and the failed read was swallowed. The guides are now written at build.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { getLLMText, guideParams } from '../lib/llms';

const guide = (slugs: string[], body: string | Error) => ({
  url: `/docs/${slugs.join('/')}`,
  slugs,
  data: {
    title: 'Billing',
    description: 'Prepaid credits.',
    getText: async () => { if (body instanceof Error) throw body; return body; },
  },
});
const apiPage = (slugs: string[]) => ({
  url: `/docs/${slugs.join('/')}`,
  slugs,
  data: { title: 'GET /v1/sandboxes', getSchema: () => ({ bundled: { openapi: '3.1.0' } }) },
});

test('the params written at build are the guides, not the API pages', () => {
  const pages = [guide(['billing'], 'x'), apiPage(['api', 'sandboxes', 'getV1Sandboxes']),
    guide(['self-hosting', 'architecture', 'storage'], 'x')] as any[];
  assert.deepEqual(guideParams(pages), [{ slug: ['billing'] }, { slug: ['self-hosting', 'architecture', 'storage'] }]);
});

test('a guide read at build carries its whole page under the header', async () => {
  const text = await getLLMText(guide(['billing'], '---\ntitle: Billing\n---\n\nPlatinum billing is prepaid.\n') as any);
  assert.equal(text, '# Billing\nPrepaid credits.\nURL: /docs/billing\n\nPlatinum billing is prepaid.\n');
});

test('a guide whose file is missing logs the failure instead of passing off the header as the page', async () => {
  const errors: string[] = [];
  const real = console.error;
  console.error = (m: string) => { errors.push(m); };
  let text: string;
  try {
    text = await getLLMText(guide(['billing'], new Error("ENOENT: no such file, open '/vercel/path0/apps/web/content/docs/billing.md'")) as any);
  } finally {
    console.error = real;
  }
  assert.equal(text, '# Billing\nPrepaid credits.\nURL: /docs/billing\n');
  assert.equal(errors.length, 1);
  assert.match(errors[0], /llms: no markdown for \/docs\/billing: ENOENT/);
});

test('app/md/[...slug]/route.ts writes the guides at build and never revalidates', () => {
  const src = readFileSync(resolve(import.meta.dirname, '../app/md/[...slug]/route.ts'), 'utf8');
  // The guides, then the blog posts' twins (/md/blog/<slug>): both are files only the build machine has.
  assert.match(src, /export function generateStaticParams\(\) \{\s*return \[\.\.\.guideParams\(source\.getPages\(\)\), \.\.\.posts\.map/);
  assert.match(src, /export const revalidate = false;/);
});
