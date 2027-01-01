// LLM-facing text for the docs. Every page reduces to a titled markdown block;
// the guides are already plain .md so getText('raw') is the source itself, and
// OpenAPI virtual pages fall back to their bundled schema JSON.
import type { source } from '@/lib/source';
import type { InferPageType } from 'fumadocs-core/source';

type LLMPage = InferPageType<typeof source>;

// Every Fumadocs OpenAPI virtual page for a document receives the same bundled
// document from data.getSchema(). Keep it once in llms-full.txt, while retaining
// the header (and therefore the URL) for every operation page.
type PreparedLLMText = {
  url: string;
  header: string;
  markdown?: string;
  bundledSchema?: string;
};

async function prepareLLMText(page: LLMPage): Promise<PreparedLLMText> {
  const data: any = page.data;
  const header =
    `# ${data.title ?? page.url}\n` +
    (data.description ? `${data.description}\n` : '') +
    `URL: ${page.url}\n`;
  if (typeof data.getText === 'function') {
    // A failed read is logged: swallowed, it served every /md guide as its header
    // alone on prod for months (app/md/[...slug]/route.ts).
    let body: string = await data.getText('raw').catch((e: unknown) => {
      console.error(`llms: no markdown for ${page.url}: ${e instanceof Error ? e.message : String(e)}`);
      return '';
    });
    // The header already carries title/description — drop the raw frontmatter
    // block so the copied markdown doesn't state them twice.
    body = body.replace(/^\s*---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
    if (body.trim()) return { url: page.url, header, markdown: body.trimStart() };
  }
  if (typeof data.getSchema === 'function') {
    return {
      url: page.url,
      header,
      bundledSchema: JSON.stringify(data.getSchema().bundled, null, 2),
    };
  }
  return { url: page.url, header };
}

function renderLLMText(text: PreparedLLMText, canonicalLocation?: string): string {
  if (text.markdown) return `${text.header}\n${text.markdown}`;
  if (text.bundledSchema) {
    if (canonicalLocation !== undefined) {
      return `${text.header}\nOpenAPI schema: the complete bundled API schema is included at ${canonicalLocation}.`;
    }
    return `${text.header}\n\`\`\`json\n${text.bundledSchema}\n\`\`\``;
  }
  return text.header;
}

/** The /md params to write at build: the guides, whose text is a file only the build machine has. */
export function guideParams(pages: Iterable<LLMPage>): { slug: string[] }[] {
  return Array.from(pages)
    .filter((p) => typeof (p.data as any).getText === 'function')
    .map((p) => ({ slug: p.slugs }));
}

export async function getLLMText(page: LLMPage): Promise<string> {
  return renderLLMText(await prepareLLMText(page));
}

export async function getLLMCorpus(pages: Iterable<LLMPage>): Promise<string> {
  // Prepare raw markdown concurrently, then process the results in source order
  // so the first page with a bundled OpenAPI document stays its canonical URL.
  const prepared = await Promise.all(Array.from(pages, prepareLLMText));
  const schemaLocations = new Map<string, string>();
  return prepared.map((text) => {
    if (!text.bundledSchema) return renderLLMText(text);
    const canonicalLocation = schemaLocations.get(text.bundledSchema);
    if (canonicalLocation === undefined) schemaLocations.set(text.bundledSchema, text.url);
    return renderLLMText(text, canonicalLocation);
  }).join('\n\n---\n\n');
}
