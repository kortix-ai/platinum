// `s/<find>/<replace>/g` for `sed -E`, whatever characters the operands hold.
//
// The delimiter is always `/`; every `/` the caller did not already escape is
// escaped, so it is a literal in both the regex and the replacement. The old
// code picked the first of six delimiters absent from both operands and fell
// back to `|` when all six were present, so a replacement like a URL with a
// `|` in it made sed reject the expression and left every file unchanged.
// A caller's own escapes (`\/`, `\.`, `\1`) pass through untouched; a trailing
// lone backslash is made literal so it cannot escape the closing delimiter.
// A newline in the replacement is inserted literally (backslash-newline); one
// in `find` becomes `\n`, which line-oriented sed never matches, as before.
export function sedSubstExpr(find: string, replace: string): string {
  return `s/${escapeOperand(find, '\\n')}/${escapeOperand(replace, '\\\n')}/g`;
}

function escapeOperand(s: string, newline: string): string {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\') {
      if (i + 1 >= s.length) { out += '\\\\'; break; }
      const next = s[++i];
      out += next === '\n' ? newline : '\\' + next;
      continue;
    }
    if (ch === '/') out += '\\/';
    else if (ch === '\n') out += newline;
    else out += ch;
  }
  return out;
}
