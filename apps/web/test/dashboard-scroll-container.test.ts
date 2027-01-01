// Only the content pane scrolls in the dashboard; the page itself never does, so the rail never moves.
// An absolutely positioned element in the pane (an sr-only radio, a popover that does not portal) is placed against
// its nearest positioned ancestor. With .dx-main unpositioned that was the page wrapper: Referrals' hidden payout
// radios landed at y=1079 in a 731px window and the whole document grew a scrollbar that scrolled the rail away
// (2026-11-25). The pane is that ancestor now, and the option cards hold their own hidden radios.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const css = readFileSync(join(__dirname, '../app/dashboard/shell.css'), 'utf8');
const rule = (sel: string) => {
  const m = css.match(new RegExp(`(^|\\n)${sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\{([^}]*)\\}`));
  return m ? m[2] : '';
};

test('the content pane is the scroll container and the containing block of what is inside it', () => {
  const main = rule('.dx-main');
  assert.match(main, /overflow-y:\s*auto/);
  assert.match(main, /position:\s*relative/);
});

test('an option card is the containing block of its visually hidden radio', () => {
  assert.match(rule('.dx-choice'), /position:\s*relative/);
});
