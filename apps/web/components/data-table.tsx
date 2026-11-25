// The dashboard's one list table: a hairline frame, a muted header row, rows split by hairlines, horizontal scroll
// on narrow screens. Every list page (sandboxes, volumes, secrets, webhooks, audit, API keys…) renders this exact
// shape, so new tables use this instead of re-typing the wrapper. Styles: globals.css `.data-table` / `.frame`,
// re-skinned by app/dashboard/shell.css.
//
//   h(DataTable, { head: [h('th', null, 'name'), h('th', { className: 'text-right' }, 'actions')] }, rows)
//
// Actions go in the last column, right-aligned: icon buttons (IconBtn) or a "⋯" row menu, the same 28px controls
// the secrets table uses.
import type { ReactNode } from 'react';
import { Frame } from '@/components/ui/data';

export function DataTable({ head, children, className = '' }: {
  /** The <th> cells of the header row. */
  head: ReactNode;
  /** The <tr> rows (or a skeleton / empty-state row). */
  children: ReactNode;
  /** Extra classes on the frame (spacing such as `mb-6`). */
  className?: string;
}) {
  return (
    <Frame className={('overflow-x-auto ' + className).trim()}>
      <table className="w-full data-table">
        <thead className="bg-zinc-950 text-zinc-500">
          <tr>{head}</tr>
        </thead>
        <tbody className="divide-y divide-zinc-900">{children}</tbody>
      </table>
    </Frame>
  );
}
