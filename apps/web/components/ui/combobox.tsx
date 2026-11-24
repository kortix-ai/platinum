'use client';

// Combobox: a text input that filters a listbox (WAI-ARIA 1.2 combobox, list autocomplete).
// Focus stays in the input; the active option is announced through aria-activedescendant.
// Keys: ArrowDown/ArrowUp open and move, Home/End jump, Enter picks, Escape closes then clears.

import { Check, CaretDown as ChevronDown, MagnifyingGlass as Search } from '@phosphor-icons/react';
import { useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { cx } from './cx';

export type ComboOption = { value: string; label: string; hint?: ReactNode };

export function Combobox({
  options, value, onValueChange, placeholder, id: given, className, emptyText = 'No match.',
  'aria-describedby': describedBy, 'aria-invalid': invalid,
}: {
  options: ComboOption[];
  value: string | null;
  onValueChange: (value: string | null) => void;
  placeholder?: string;
  id?: string;
  className?: string;
  emptyText?: ReactNode;
  'aria-describedby'?: string;
  'aria-invalid'?: boolean;
}) {
  const auto = useId();
  const id = given ?? `cb${auto}`;
  const listId = `${id}-list`;
  const selected = options.find(o => o.value === value) ?? null;
  const [query, setQuery] = useState<string | null>(null);   // null: show the selected label, unfiltered
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);

  const shown = useMemo(() => {
    const q = (query ?? '').trim().toLowerCase();
    return q ? options.filter(o => o.label.toLowerCase().includes(q) || o.value.toLowerCase().includes(q)) : options;
  }, [options, query]);

  const openAt = (index: number) => { setOpen(true); setActive(Math.max(0, Math.min(index, shown.length - 1))); };
  const pick = (o: ComboOption) => { onValueChange(o.value); setQuery(null); setOpen(false); };

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        if (open) setActive(i => Math.min(i + 1, shown.length - 1));
        else openAt(Math.max(0, shown.findIndex(o => o.value === value)));
        break;
      case 'ArrowUp':
        e.preventDefault();
        if (open) setActive(i => Math.max(i - 1, 0));
        else openAt(shown.length - 1);
        break;
      case 'Home': if (open) { e.preventDefault(); setActive(0); } break;
      case 'End': if (open) { e.preventDefault(); setActive(shown.length - 1); } break;
      case 'Enter': if (open && shown[active]) { e.preventDefault(); pick(shown[active]); } break;
      case 'Escape':
        if (open) { e.preventDefault(); setOpen(false); setQuery(null); }
        else if (value) { e.preventDefault(); onValueChange(null); }
        break;
      case 'Tab': setOpen(false); setQuery(null); break;
    }
  };

  const activeId = open && shown[active] ? `${id}-opt-${shown[active].value}` : undefined;

  return (
    <div className={cx('ui-combobox', className)}>
      <div className="ui-input-group" data-invalid={invalid ? '' : undefined}>
        <span className="ui-addon" aria-hidden><Search strokeWidth={1.5} /></span>
        <input
          ref={input}
          id={id}
          className="ui-input"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={listId}
          aria-activedescendant={activeId}
          aria-describedby={describedBy}
          aria-invalid={invalid || undefined}
          autoComplete="off"
          spellCheck={false}
          placeholder={placeholder}
          value={query ?? selected?.label ?? ''}
          onChange={e => { setQuery(e.target.value); setOpen(true); setActive(0); }}
          onKeyDown={onKey}
          onBlur={() => { setOpen(false); setQuery(null); }}
          onClick={() => (open ? setOpen(false) : openAt(0))}
        />
        <button type="button" tabIndex={-1} aria-hidden className="ui-addon" style={{ border: 0, cursor: 'pointer' }}
          onMouseDown={e => { e.preventDefault(); input.current?.focus(); if (open) setOpen(false); else openAt(0); }}>
          <ChevronDown strokeWidth={1.5} />
        </button>
      </div>
      {/* The listbox stays in the DOM so aria-controls always points at something. */}
      <ul id={listId} role="listbox" aria-label="Suggestions" hidden={!open}
        className="ui-layer ui-listbox ui-combobox-pop" style={{ margin: 0, listStyle: 'none' }}>
        {shown.length === 0 && <li className="ui-combobox-empty" role="presentation">{emptyText}</li>}
        {shown.map((o, i) => (
          <li key={o.value} id={`${id}-opt-${o.value}`} role="option" aria-selected={o.value === value}
            className="ui-option" data-active={i === active ? '' : undefined}
            onMouseDown={e => e.preventDefault()} onMouseMove={() => setActive(i)} onClick={() => pick(o)}>
            {o.value === value && <span className="ui-option-check"><Check strokeWidth={2} /></span>}
            <span>{o.label}</span>
            {o.hint && <span className="ui-option-hint">{o.hint}</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}
