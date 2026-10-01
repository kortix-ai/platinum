// Evaluates the `${{ }}` expressions the controller itself needs (concurrency
// group names), with GitHub's semantics for the subset used there: property
// paths, string/number/boolean literals, ==, !=, !, &&, || and parentheses.
// && and || return an operand, not a boolean, which is what makes
// `cond && 'a' || 'b'` work as a ternary.

type Ctx = Record<string, unknown>;

export function interpolate(template: string, ctx: Ctx): string {
  return template.replace(/\$\{\{([\s\S]*?)\}\}/g, (_, e) => {
    const v = evaluate(e, ctx);
    return v === null || v === undefined ? '' : String(v);
  });
}

export function evaluate(src: string, ctx: Ctx): unknown {
  const toks = src.match(/'(?:[^']|'')*'|==|!=|&&|\|\||[!()]|[A-Za-z_][\w.-]*|\d+(?:\.\d+)?|\S/g) ?? [];
  let i = 0;
  const peek = () => toks[i];
  const next = () => toks[i++];

  const primary = (): unknown => {
    const t = next();
    if (t === undefined) throw new Error(`unexpected end of expression: ${src}`);
    if (t === '(') { const v = or(); next(); return v; }
    if (t === '!') return !truthy(primary());
    if (t.startsWith("'")) return t.slice(1, -1).replace(/''/g, "'");
    if (/^\d/.test(t)) return Number(t);
    if (t === 'true') return true;
    if (t === 'false') return false;
    if (t === 'null') return null;
    return t.split('.').reduce<unknown>((o, k) => (o && typeof o === 'object' ? (o as Ctx)[k] : undefined), ctx);
  };
  const eq = (): unknown => {
    let l = primary();
    while (peek() === '==' || peek() === '!=') {
      const op = next();
      const r = primary();
      // GitHub compares strings case-insensitively.
      const same = typeof l === 'string' && typeof r === 'string' ? l.toLowerCase() === r.toLowerCase() : l === r;
      l = op === '==' ? same : !same;
    }
    return l;
  };
  const and = (): unknown => {
    let l = eq();
    while (peek() === '&&') { next(); const r = eq(); l = truthy(l) ? r : l; }
    return l;
  };
  const or = (): unknown => {
    let l = and();
    while (peek() === '||') { next(); const r = and(); l = truthy(l) ? l : r; }
    return l;
  };
  return or();
}

const truthy = (v: unknown) => !(v === false || v === 0 || v === '' || v === null || v === undefined);
