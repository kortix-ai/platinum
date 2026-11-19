// Evaluates the `${{ }}` expressions the controller itself needs (concurrency
// group names), with GitHub's semantics for the subset used there: property
// paths/wildcard projections, contains, literals, ==, !=, !, &&, || and parentheses.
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
  const toks = src.match(/'(?:[^']|'')*'|==|!=|&&|\|\||[!()]|[A-Za-z_][\w.-]*(?:\*[\w.-]*)*|\d+(?:\.\d+)?|\S/g) ?? [];
  let i = 0;
  const peek = () => toks[i];
  const next = () => toks[i++];

  const primary = (): unknown => {
    const t = next();
    if (t === undefined) throw new Error(`unexpected end of expression: ${src}`);
    if (t === '(') { const v = or(); next(); return v; }
    if (t === '!') return !truthy(primary());
    if (t === 'contains' && peek() === '(') {
      next();
      const haystack = or();
      if (next() !== ',') throw new Error('contains requires two arguments');
      const needle = or();
      if (next() !== ')') throw new Error('contains requires a closing parenthesis');
      if (Array.isArray(haystack)) {
        for (const value of haystack) if (same(value, needle)) return true;
        return false;
      }
      if ((haystack !== null && typeof haystack === 'object')
        || (needle !== null && typeof needle === 'object')) return false;
      return String(haystack ?? '').toLowerCase().includes(String(needle ?? '').toLowerCase());
    }
    if (t.startsWith("'")) return t.slice(1, -1).replace(/''/g, "'");
    if (/^\d/.test(t)) return Number(t);
    if (t === 'true') return true;
    if (t === 'false') return false;
    if (t === 'null') return null;
    return propertyPath(ctx, t.split('.'));
  };
  const eq = (): unknown => {
    let l = primary();
    while (peek() === '==' || peek() === '!=') {
      const op = next();
      const r = primary();
      l = op === '==' ? same(l, r) : !same(l, r);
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
  const result = or();
  if (i !== toks.length) throw new Error(`unsupported expression token: ${peek()}`);
  return result;
}

const truthy = (v: unknown) => !(v === false || v === 0 || v === '' || v === null || v === undefined);

const same = (a: unknown, b: unknown) =>
  typeof a === 'string' && typeof b === 'string' ? a.toLowerCase() === b.toLowerCase() : a === b;

function propertyPath(value: unknown, parts: string[], start = 0): unknown {
  for (let i = start; i < parts.length; i++) {
    const part = parts[i];
    if (part === '*') {
      const projected: unknown[] = [];
      if (Array.isArray(value)) {
        for (const child of value) projected.push(propertyPath(child, parts, i + 1));
      } else if (value && typeof value === 'object') {
        for (const key in value) {
          if (Object.hasOwn(value, key)) projected.push(propertyPath((value as Ctx)[key], parts, i + 1));
        }
      }
      return projected;
    }
    value = value && typeof value === 'object' ? (value as Ctx)[part] : undefined;
  }
  return value;
}
