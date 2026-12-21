'use client';

// Combobox: a text input that filters a listbox (WAI-ARIA 1.2 combobox, list autocomplete).
// Focus stays in the input; the active option is announced through aria-activedescendant.
// Keys: ArrowDown/ArrowUp open and move, Home/End jump, Enter picks, Escape closes then clears.

import { CaretDown as ChevronDown, MagnifyingGlass as Search } from '@phosphor-icons/react';
import { useId, useRef, type ReactNode } from 'react';
import { Combobox as BaseCombobox, ComboboxEmpty, ComboboxItem, ComboboxList, ComboboxPopup, ComboboxPrimitive } from '@/components/base/combobox';
import { InputGroup, InputGroupAddon, InputGroupInput, inputGroupAddonClassName } from '@/components/base/input-group';
import { cn } from '@/lib/utils';
import { usePortalContainer } from './portal';
import { cx } from './cx';

export type ComboOption = { value: string; label: string; hint?: ReactNode };

export function Combobox({
  options, value, onValueChange, onInputValueChange, placeholder, id: given, className, emptyText = 'No match.',
  'aria-label': label, 'aria-describedby': describedBy, 'aria-invalid': invalid,
}: {
  options: ComboOption[];
  value: string | null;
  onValueChange: (value: string | null) => void;
  /** What is typed, for a list the server searches: put what it finds in `options`. */
  onInputValueChange?: (typed: string) => void;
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
  const selected = options.find(o => o.value === value) ?? null;
  const group = useRef<HTMLDivElement>(null);
  return (
    <BaseCombobox<ComboOption>
      autoHighlight
      items={options}
      value={selected}
      onValueChange={o => onValueChange(o ? o.value : null)}
      onInputValueChange={v => onInputValueChange?.(v)}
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
          {(o: ComboOption) => (
            <ComboboxItem key={o.value} value={o} className="ui-option">
              <span>{o.label}</span>
              {o.hint && <span className="ms-auto text-[12px] text-muted-foreground">{o.hint}</span>}
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxPopup>
    </BaseCombobox>
  );
}
