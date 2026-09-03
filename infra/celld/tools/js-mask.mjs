// WHICH BYTES OF A SOURCE FILE ARE COMMENTARY.
//
// Both auditors find their mutation sites with a regex over raw text, and this
// file's own package caught them out: r2.js opens with
//
//   //   • a missing object is NULL, not a 404 exception. Code that does
//   //     `const o = await bucket.get(k); if (!o) ...` is the normal shape
//
// `; if (!o)` matches the "a conditional starts here" pattern, so the auditor
// dutifully rewrote a sentence to `if (false)`, ran the suites, saw nothing
// change and reported r2.js:10 as an untested guard. It is prose.
//
// A finding that is not real costs more than a missing one: it sends someone to
// write a claim for code that does not exist. Same failure the suite map had —
// the tool reporting confidently about something it never actually examined.
//
// COMMENTS ONLY, not string literals. Masking strings as well would need to
// tell a regex literal from a division, and a regex holding a quote — this
// package has `/^([\w-]+)(?:([~^$*|]?=)"?'?([^"']*)"?'?)?$/` — would swallow
// real code up to the next matching quote and silently shrink the audit.
// Under-auditing while reporting success is the failure worth avoiding here, so
// the scanner does less and stays right.

/** A byte mask over `src`: 1 where the byte is inside a // or /* comment. */
export function commentMask(src) {
  const mask = new Uint8Array(src.length);
  let i = 0;
  while (i < src.length) {
    if (src[i] === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i);
      const end = nl === -1 ? src.length : nl;
      mask.fill(1, i, end);
      i = end;
      continue;
    }
    if (src[i] === "/" && src[i + 1] === "*") {
      const close = src.indexOf("*/", i + 2);
      const end = close === -1 ? src.length : close + 2;
      mask.fill(1, i, end);
      i = end;
      continue;
    }
    i++;
  }
  return mask;
}
