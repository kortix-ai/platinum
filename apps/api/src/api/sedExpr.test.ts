import { describe, expect, test } from 'bun:test';
import { sedSubstExpr } from './sedExpr';

// Runs the expression through the real sed on this machine (GNU on CI, BSD on
// a Mac): the contract is what sed does with it, not what the string looks like.
function sedE(expr: string, input: string): { out: string; code: number } {
  const p = Bun.spawnSync(['sed', '-E', expr], { stdin: new TextEncoder().encode(input) });
  return { out: new TextDecoder().decode(p.stdout), code: p.exitCode ?? -1 };
}

describe('sedSubstExpr', () => {
  test('a replacement holding every delimiter the old code picked from is applied, not rejected', () => {
    // giga files.deep.replace_never_silently_noops: the old fallback delimiter `|` was in the text.
    const r = sedE(sedSubstExpr('old', 'u/r#l|x!y@z%'), 'KEY=old\n');
    expect(r.code).toBe(0);
    expect(r.out).toBe('KEY=u/r#l|x!y@z%\n');
  });

  test('slashes are literal in both operands', () => {
    expect(sedE(sedSubstExpr('a/b', 'c/d'), 'x a/b y\n').out).toBe('x c/d y\n');
    expect(sedE(sedSubstExpr('https://old.example/x', 'https://new.example/y'), 'u=https://old.example/x\n').out)
      .toBe('u=https://new.example/y\n');
  });

  test("the caller's own escapes and ERE syntax pass through", () => {
    expect(sedE(sedSubstExpr('a\\/b', 'c'), 'a/b\n').out).toBe('c\n');
    expect(sedE(sedSubstExpr('v([0-9]+)\\.([0-9]+)', 'v\\2.\\1'), 'v1.22\n').out).toBe('v22.1\n');
    expect(sedE(sedSubstExpr('x|y', 'z'), 'x y\n').out).toBe('z z\n');
  });

  test('a trailing backslash cannot escape the closing delimiter', () => {
    const r = sedE(sedSubstExpr('a', 'b\\'), 'a\n');
    expect(r.code).toBe(0);
    expect(r.out).toBe('b\\\n');
  });

  test('a newline in the replacement is inserted literally', () => {
    expect(sedE(sedSubstExpr('a', 'b\nc'), 'a\n').out).toBe('b\nc\n');
  });
});
