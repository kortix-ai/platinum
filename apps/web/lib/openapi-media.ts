// Media types the reference renderer (fumadocs-openapi) can draw a body for. Any other type in a request or a response
// (application/zstd on PUT /v1/browsers/profiles/{id}/archive, 12-06) makes the whole docs build throw "Media type …
// is not supported". Such a body is shown as application/octet-stream, its real type kept in the description.
const RENDERABLE_MEDIA = /^(application\/(json|[a-z0-9.+-]*\+json|octet-stream|x-www-form-urlencoded|x-ndjson)|multipart\/form-data|text\/[a-z0-9.+-]+|\*\/\*)$/i;

/** Rename unrenderable media types of every request body and response to application/octet-stream. Returns the count. */
export function normalizeMediaTypes(spec: any): number {
  let n = 0;
  const fix = (content: any) => {
    if (!content || typeof content !== 'object') return;
    for (const type of Object.keys(content)) {
      if (RENDERABLE_MEDIA.test(type.split(';')[0]!.trim())) continue;
      const body = content[type] ?? {};
      delete content[type];
      n++;
      if (content['application/octet-stream']) continue;
      const schema = { type: 'string', format: 'binary', ...(body.schema ?? {}) };
      schema.description = [schema.description, `Sent as ${type}.`].filter(Boolean).join(' ');
      content['application/octet-stream'] = { ...body, schema };
    }
  };
  for (const ops of Object.values<any>(spec?.paths ?? {})) {
    for (const op of Object.values<any>(ops ?? {})) {
      if (!op || typeof op !== 'object') continue;
      fix(op.requestBody?.content);
      for (const r of Object.values<any>(op.responses ?? {})) fix(r?.content);
    }
  }
  return n;
}
