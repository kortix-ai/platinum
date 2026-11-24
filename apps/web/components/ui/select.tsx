'use client';

// Custom listbox select on Radix (typeahead, arrow keys, Home/End, Escape, focus return).
// Use it when an option needs more than a word (a hint, a price); otherwise NativeSelect.

import * as S from '@radix-ui/react-select';
import { Check, CaretDown as ChevronDown } from '@phosphor-icons/react';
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
    <S.Root value={value} defaultValue={defaultValue} onValueChange={onValueChange} disabled={disabled}>
      <S.Trigger id={id} className={cx('ui-select-trigger', className)} aria-label={ariaLabel}
        aria-describedby={describedBy} aria-invalid={invalid || undefined}
        style={invalid ? { borderColor: 'var(--ui-danger)' } : undefined}>
        <S.Value placeholder={placeholder} />
        <S.Icon asChild><ChevronDown strokeWidth={1.5} /></S.Icon>
      </S.Trigger>
      <S.Portal container={container}>
        <S.Content position="popper" sideOffset={4} collisionPadding={8} className="ui-layer ui-listbox ui-motion">
          <S.Viewport>
            {options.map(o => (
              <S.Item key={o.value} value={o.value} disabled={o.disabled} className="ui-option">
                <S.ItemIndicator className="ui-option-check"><Check strokeWidth={2} /></S.ItemIndicator>
                <S.ItemText>{o.label}</S.ItemText>
                {o.hint && <span className="ui-option-hint">{o.hint}</span>}
              </S.Item>
            ))}
          </S.Viewport>
        </S.Content>
      </S.Portal>
    </S.Root>
  );
}
