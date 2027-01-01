// What is wrong with an answer by the schema that describes it: for tests that hold a handler to its description.
import { COMPONENTS } from './registry';

type Schema = Record<string, any>;
const typeOf = (v: unknown) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

/** `allOf` and `$ref` taken together into one schema. */
function whole(s: Schema): Schema {
  if (s.$ref) return whole({ ...COMPONENTS[s.$ref.split('/').pop()], ...Object.fromEntries(Object.entries(s).filter(([k]) => k !== '$ref')) } as Schema);
  if (!s.allOf) return s;
  const parts: Schema[] = [...s.allOf.map(whole), { properties: s.properties, required: s.required }];
  return { type: 'object', properties: Object.assign({}, ...parts.map((p) => p.properties)), required: parts.flatMap((p) => p.required ?? []) };
}

/** Each thing about `value` that `schema` does not say, or says otherwise. A field it does not name counts too. */
export function unlike(schema: Schema, value: any, at = 'it'): string[] {
  const s = whole(schema);
  if (s.oneOf) {
    const each = s.oneOf.map((one: Schema) => unlike(one, value, at));
    return each.some((p: string[]) => !p.length) ? [] : [`${at} is none of ${each.length}: ${each.map((p: string[]) => p[0]).join(' | ')}`];
  }
  const types: string[] = s.type ? [s.type].flat() : [];
  const is = typeOf(value);
  if (types.length && !types.includes(is) && !(is === 'number' && Number.isInteger(value) && types.includes('integer'))) return [`${at} is ${is}, not ${types.join(' or ')}`];
  if (value === null) return [];
  if (s.enum && !s.enum.includes(value)) return [`${at} is ${JSON.stringify(value)}, not one of ${s.enum.join(', ')}`];
  if (is === 'array') return s.items ? value.flatMap((v: unknown, i: number) => unlike(s.items, v, `${at}[${i}]`)) : [];
  if (is !== 'object') return [];
  const known = s.properties ?? {}, others = s.additionalProperties;
  return [
    ...(s.required ?? []).filter((k: string) => !(k in value)).map((k: string) => `${at}.${k} is missing`),
    ...Object.entries(value).flatMap(([k, v]) => k in known ? unlike(known[k], v, `${at}.${k}`)
      : typeof others === 'object' ? unlike(others, v, `${at}.${k}`)
        : others || !s.properties ? [] : [`${at}.${k} is not described`]),
  ];
}
