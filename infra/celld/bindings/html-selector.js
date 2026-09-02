// THE SELECTOR SUBSET HTMLRewriter ACTUALLY SUPPORTS.
//
// Not CSS in general — Cloudflare documents a specific list, and matching more
// than that would let a selector work here and silently match nothing there.
// What is supported:
//
//   *                 every element
//   tag               by name
//   #id  .class       id and class
//   [attr]            presence
//   [attr=v] [attr~=v] [attr^=v] [attr$=v] [attr*=v] [attr|=v]
//   A B               descendant
//   A > B             direct child
//
// Deliberately NOT supported, because Cloudflare does not support them either
// and a silent match is worse than a loud refusal: sibling combinators (+, ~)
// and most pseudo-classes.
const SIMPLE = /^(?:([a-zA-Z][\w-]*)|\*)?((?:[#.][\w-]+|\[[^\]]*\])*)$/;

function parseSimple(part) {
  const m = SIMPLE.exec(part.trim());
  if (!m) throw new Error(`unsupported selector: ${part}`);
  const [, tag, rest = ""] = m;
  const conds = { tag: tag ? tag.toLowerCase() : null, id: null, classes: [], attrs: [] };
  const re = /[#.][\w-]+|\[[^\]]*\]/g;
  let piece;
  while ((piece = re.exec(rest))) {
    const p = piece[0];
    if (p[0] === "#") conds.id = p.slice(1);
    else if (p[0] === ".") conds.classes.push(p.slice(1));
    else {
      const body = p.slice(1, -1);
      const am = /^([\w-]+)(?:([~^$*|]?=)"?'?([^"']*)"?'?)?$/.exec(body.trim());
      if (!am) throw new Error(`unsupported attribute selector: ${p}`);
      conds.attrs.push({ name: am[1].toLowerCase(), op: am[2] ?? null, value: am[3] ?? null });
    }
  }
  return conds;
}

/** Parse a full selector into a chain of {conds, combinator} from left to right. */
export function parseSelector(selector) {
  const parts = [];
  // Split on whitespace and '>', keeping the combinator that preceded each part.
  const tokens = selector.trim().split(/\s*(>)\s*|\s+/).filter((t) => t !== undefined && t !== "");
  let combinator = "descendant";
  for (const t of tokens) {
    if (t === ">") { combinator = "child"; continue; }
    parts.push({ conds: parseSimple(t), combinator });
    combinator = "descendant";
  }
  if (parts.length === 0) throw new Error("empty selector");
  parts[0].combinator = "root";
  return parts;
}

const attrOf = (el, name) => el.attrs.find((a) => a.name === name)?.value;

function matchesSimple(el, c) {
  if (c.tag && el.name !== c.tag) return false;
  if (c.id !== null && attrOf(el, "id") !== c.id) return false;
  if (c.classes.length) {
    const cls = (attrOf(el, "class") ?? "").split(/\s+/);
    if (!c.classes.every((k) => cls.includes(k))) return false;
  }
  for (const a of c.attrs) {
    const v = attrOf(el, a.name);
    if (v === undefined) return false;
    if (a.op === null) continue;
    switch (a.op) {
      case "=":  if (v !== a.value) return false; break;
      case "~=": if (!v.split(/\s+/).includes(a.value)) return false; break;
      case "^=": if (!v.startsWith(a.value)) return false; break;
      case "$=": if (!v.endsWith(a.value)) return false; break;
      case "*=": if (!v.includes(a.value)) return false; break;
      case "|=": if (v !== a.value && !v.startsWith(`${a.value}-`)) return false; break;
      default: return false;
    }
  }
  return true;
}

/**
 * Does `stack` (open elements, outermost first, the candidate last) match?
 *
 * Walked from the RIGHT: the last selector part must match the candidate
 * itself, and each earlier part must match some ancestor — the immediate parent
 * for `>`, any ancestor for a descendant combinator.
 */
export function matches(parts, stack) {
  if (stack.length === 0) return false;
  let si = stack.length - 1;
  let pi = parts.length - 1;
  if (!matchesSimple(stack[si], parts[pi].conds)) return false;
  si--; pi--;
  while (pi >= 0) {
    const part = parts[pi + 1]; // the combinator belongs to the part on its right
    if (part.combinator === "child") {
      if (si < 0 || !matchesSimple(stack[si], parts[pi].conds)) return false;
      si--; pi--;
    } else {
      let found = false;
      while (si >= 0) {
        if (matchesSimple(stack[si], parts[pi].conds)) { found = true; si--; pi--; break; }
        si--;
      }
      if (!found) return false;
    }
  }
  return true;
}
