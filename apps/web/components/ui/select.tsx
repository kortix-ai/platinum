'use client';

// Custom listbox select (typeahead, arrow keys, Home/End, Escape, focus return).
// Use it when an option needs more than a word (a hint, a price); otherwise NativeSelect.

import { Select as BaseSelect, SelectItem, SelectPopup, SelectTrigger, SelectValue } from '@/components/base/select';
import type { ReactNode } from 'react';
import { cx } from './cx';
import { usePortalContainer } from './portal';

export type SelectOption = { value: string; label: ReactNode; hint?: ReactNode; disabled?: boolean };

export function Select({
  value, defaultValue, onValueChange, options, placeholder, disabled, className, id,
  'aria-label': ariaLabel, 'aria-describedby': describedBy, 'aria-invalid': invalid,
}: {
  value?: string;
  defaultValue?: string;
  onValueChange?: (value: string) => void;
  options: SelectOption[];
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  id?: string;
  'aria-label'?: string;
  'aria-describedby'?: string;
  'aria-invalid'?: boolean;
}) {
  const container = usePortalContainer();
  return (
    <BaseSelect
      value={value === undefined ? undefined : value === '' ? null : value}
      defaultValue={defaultValue === '' ? null : defaultValue}
      onValueChange={v => { if (v != null) onValueChange?.(String(v)); }}
      disabled={disabled}
      items={options.map(o => ({ value: o.value, label: o.label }))}
    >
      <SelectTrigger id={id} className={cx('ui-select-trigger', className)} aria-label={ariaLabel}
        aria-describedby={describedBy} aria-invalid={invalid || undefined}>
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectPopup portalProps={{ container }} className="ui-listbox">
        {options.map(o => (
          <SelectItem key={o.value} value={o.value} disabled={o.disabled} hint={o.hint} className="ui-option">{o.label}</SelectItem>
        ))}
      </SelectPopup>
    </BaseSelect>
  );
}
