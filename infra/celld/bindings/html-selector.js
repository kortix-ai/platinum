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
  // WALKED WITH BACKTRACKING, because a greedy walk gets descendants wrong.
  //
  // This used to scan right to left and, for a descendant combinator, take the
  // FIRST ancestor that matched. That choice is optimal while the parts to its
  // left are also descendants — an inner match always leaves more stack — but a
  // `>` to the left turns it into a commitment:
  //
  //   div > section p   against   <div><section><section><p>
  //
  // The outer section's parent IS the div and the p IS its descendant, so CSS
  // matches. The greedy walk took the INNER section, found its parent was a
  // section rather than a div, and returned false with no second attempt. The
  // handler simply never fired: no error, page out unmodified, and the same
  // selector works on Cloudflare.
  //
  // So: a sweep over positions rather than a single path. prev[si] means
  // "parts[0..pi] are satisfied with parts[pi] matching stack[si]". A child
  // combinator reads one position back; a descendant reads a running OR of
  // every position before. O(parts x depth) and no recursion, so a deep
  // document with a long selector cannot make this explode.
  let prev = stack.map((el) => matchesSimple(el, parts[0].conds));
  for (let pi = 1; pi < parts.length; pi++) {
    const child = parts[pi].combinator === "child";
    const next = new Array(stack.length).fill(false);
    let anyBefore = false; // OR of prev[0 .. si-1], maintained as si advances
    for (let si = 0; si < stack.length; si++) {
      // The marker has to sit within five lines of the operator it explains,
      // which is why it is last rather than first: the auditor reads the lines
      // immediately above the mutation site, and an explanation further up is
      // not found. It reported this boundary as unpinned twice for that reason.
      //
      // AUDIT-EQUIVALENT: si > 0 only avoids reading prev[-1], which is undefined and falsy anyway, and the answer is compared with === true.
      next[si] = matchesSimple(stack[si], parts[pi].conds)
        && (child ? si > 0 && prev[si - 1] : anyBefore);
      anyBefore = anyBefore || prev[si];
    }
    prev = next;
  }
  // The last part must match the CANDIDATE, which is the element on top. An
  // empty stack falls out of this on its own — prev is empty, prev[-1] is
  // undefined — so there is no separate guard for it to go stale.
  return prev[stack.length - 1] === true;
}
