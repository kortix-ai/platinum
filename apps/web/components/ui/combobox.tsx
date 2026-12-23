'use client';

// Combobox: a text input that filters a listbox (WAI-ARIA 1.2 combobox, list autocomplete).
// Focus stays in the input; the active option is announced through aria-activedescendant.
// Keys: ArrowDown/ArrowUp open and move, Home/End jump, Enter picks, Escape closes then clears.

import { CaretDown as ChevronDown, MagnifyingGlass as Search } from '@phosphor-icons/react';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Combobox as BaseCombobox, ComboboxEmpty, ComboboxItem, ComboboxList, ComboboxPopup, ComboboxPrimitive } from '@/components/base/combobox';
import { InputGroup, InputGroupAddon, InputGroupInput, inputGroupAddonClassName } from '@/components/base/input-group';
import { cn } from '@/lib/utils';
import { usePortalContainer } from './portal';
import { cx } from './cx';

export type ComboOption = { value: string; label: string; hint?: ReactNode };

/** An option's height, the height the popup stops at (components/base/combobox.tsx), and the rows kept past each edge. */
const ROW = 36, POPUP = 320, SPARE = 6;

/** The options in view, so that a list of thousands opens and scrolls like a short one. */
function Rows({ active, typed, onEndReached }: { active: { index: number; scroll: boolean } | null; typed: string; onEndReached?: () => void }) {
  const rows = ComboboxPrimitive.useFilteredItems<ComboOption>();
  const box = useRef<HTMLDivElement>(null);
  const [first, setFirst] = useState(0);
  const viewport = () => box.current?.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
  const scrollTo = (top: number) => { const v = viewport(); if (v) { v.scrollTop = top; setFirst(Math.floor(v.scrollTop / ROW)); } };
  const any = rows.length > 0;
  useEffect(() => {
    const v = viewport();
    const on = () => v && setFirst(Math.floor(v.scrollTop / ROW));
    v?.addEventListener('scroll', on, { passive: true });
    return () => v?.removeEventListener('scroll', on);
  }, [any]);
  useLayoutEffect(() => scrollTo(0), [typed]);
  useLayoutEffect(() => {
    const v = viewport();
    if (!v || !active?.scroll) return;
    const top = active.index * ROW, low = top + ROW + 8 - (v.clientHeight || POPUP);
    if (top < v.scrollTop) scrollTo(top); else if (low > v.scrollTop) scrollTo(low);
  }, [active]);
  const end = first + Math.ceil(POPUP / ROW) + SPARE, atEnd = end >= rows.length;
  useEffect(() => { if (atEnd) onEndReached?.(); }, [atEnd, first, rows.length, typed, onEndReached]);
  if (!any) return null;
  const from = Math.max(0, first - SPARE);
  const shown = Array.from({ length: Math.max(0, Math.min(end, rows.length) - from) }, (_, i) => from + i);
  // The highlighted option stays, wherever the list is scrolled to: Enter picks it.
  if (active && active.index < rows.length && !shown.includes(active.index)) shown.push(active.index);
  const longest = rows.reduce((a, b) => (b.label.length > a.label.length ? b : a));
  const inside = (o: ComboOption) => <><span className="truncate">{o.label}</span>{o.hint && <span className="ms-auto text-[12px] text-muted-foreground">{o.hint}</span>}</>;
  return (
    <div ref={box} role="presentation" className="relative" style={{ height: rows.length * ROW }}>
      {/* Rows out of the flow give the popup no width: the longest one does. */}
      <div aria-hidden className="pt-option invisible ps-[30px] pe-[10px]">{inside(longest)}</div>
      {shown.map((i) => (
        <ComboboxItem key={rows[i].value} value={rows[i]} index={i} aria-setsize={rows.length} aria-posinset={i + 1} className="ui-option"
          style={{ position: 'absolute', top: i * ROW, left: 0, right: 0, height: ROW }}>{inside(rows[i])}</ComboboxItem>
      ))}
    </div>
  );
}

export function Combobox({
  options, value, onValueChange, onInputValueChange, onEndReached, filter, status, placeholder, id: given, className, emptyText = 'No match.',
  'aria-label': label, 'aria-describedby': describedBy, 'aria-invalid': invalid,
}: {
  options: ComboOption[];
  value: string | null;
  onValueChange: (value: string | null) => void;
  /** What is typed, for a list the server searches: put what it finds in `options`. */
  onInputValueChange?: (typed: string) => void;
  /** The end of the list is in view, for a list that comes in pages: add the next one to the end of `options`. */
  onEndReached?: () => void;
  /** Which options what is typed keeps, when not the usual match: a list the server searches matches as it does. */
  filter?: (option: ComboOption, typed: string) => boolean;
  /** Shown under the options, for a search that goes on. */
  status?: ReactNode;
  placeholder?: string;
  id?: string;
  className?: string;
  emptyText?: ReactNode;
  'aria-label'?: string;
  'aria-describedby'?: string;
  'aria-invalid'?: boolean;
}) {
  const auto = useId();
  const id = given ?? `cb${auto}`;
  const container = usePortalContainer();
  // The same object until the choice changes: a new one puts its label in the input, over what is being typed.
  const chosen = options.find(o => o.value === value)?.label;
  const selected = useMemo(() => (value === null || chosen === undefined ? null : { value, label: chosen }), [value, chosen]);
  const group = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState<{ index: number; scroll: boolean } | null>(null);
  const [typed, setTyped] = useState('');
  return (
    <BaseCombobox<ComboOption>
      autoHighlight
      virtualized
      filter={filter}
      onItemHighlighted={(_, by) => setActive(by.index < 0 ? null : { index: by.index, scroll: by.reason !== 'pointer' })}
      items={options}
      value={selected}
      onValueChange={o => onValueChange(o ? o.value : null)}
      onInputValueChange={(v, by) => {
        // A picked option also fills the input; that is not a search.
        const now = by.reason === 'input-change' ? v : '';
        setTyped(now); onInputValueChange?.(now);
      }}
      itemToStringLabel={o => o.label}
      itemToStringValue={o => o.value}
      isItemEqualToValue={(a, b) => a.value === b.value}
    >
      <ComboboxPrimitive.InputGroup ref={group} render={<InputGroup className={cx('ui-combobox ui-input-group', className)} data-invalid={invalid ? '' : undefined} />}>
        <InputGroupAddon aria-hidden><Search strokeWidth={1.5} /></InputGroupAddon>
        <ComboboxPrimitive.Input id={id} placeholder={placeholder} aria-label={label} aria-describedby={describedBy}
          aria-invalid={invalid || undefined} spellCheck={false}
          render={<InputGroupInput nativeInput className="ui-input" />} />
        <ComboboxPrimitive.Trigger aria-hidden tabIndex={-1}
          render={<button type="button" className={cn(inputGroupAddonClassName, 'cursor-pointer border-0 last:border-l-0')} />}>
          <ChevronDown strokeWidth={1.5} />
        </ComboboxPrimitive.Trigger>
      </ComboboxPrimitive.InputGroup>
      <ComboboxPopup portalProps={{ container }} anchor={group} aria-label="Suggestions" className="ui-listbox">
        <ComboboxEmpty>{emptyText}</ComboboxEmpty>
        <ComboboxList>
          <Rows active={active} typed={typed} onEndReached={onEndReached} />
        </ComboboxList>
        {status && <div role="status" className="p-[10px] text-[13px] text-muted-foreground">{status}</div>}
      </ComboboxPopup>
    </BaseCombobox>
  );
}
