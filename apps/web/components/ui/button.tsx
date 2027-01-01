'use client';

import type { ButtonHTMLAttributes, ReactNode, Ref } from 'react';
import { Button as BaseButton, type ButtonSize as BaseSize } from '@/components/base/button';
import { RadioGroupPrimitive, RadioPrimitive } from '@/components/base/radio-group';
import { SegmentedControl, SegmentedControlItem } from '@/components/base/segmented-control';
import { cx } from './cx';

// Which variant, in the product (dashboard, admin):
//   accent     the one main action of a surface: a page's create/connect button ("New sandbox", "Add repositories"),
//              an empty state's call to action, a dialog's or a card's confirm. One per surface, with AddIcon on creates.
//   secondary  every other action next to it (Cancel, Sync, Refresh, Download).
//   ghost      quiet actions inside rows and toolbars; icon-only buttons.
//   danger*    destructive actions; a dialog that deletes uses `danger` for its confirm, not accent.
//   primary    the sign-in screen only (its own dark-pinned styling). Never in the dashboard.
export type ButtonVariant = 'primary' | 'accent' | 'secondary' | 'ghost' | 'text' | 'danger' | 'danger-outline' | 'danger-ghost';
export type ButtonSize = 'sm' | 'md';

export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Icon-only: square, and `aria-label` is required. */
  icon?: boolean;
  /** Shows the loader, keeps the label, and ignores clicks without leaving the tab order. */
  loading?: boolean;
  ref?: Ref<HTMLButtonElement>;
};

/** Grows the target to 44px tall without moving anything (hit-area in app/globals.css). */
export function hitArea(variant: ButtonVariant, size: ButtonSize) {
  if (variant === 'text') return 'hit-area-y-3';
  return size === 'sm' ? 'hit-area-y-[6px]' : 'hit-area-y-[4px]';
}

/** The base Button (components/base/button.tsx) under Platinum's API. The `ui-btn` class and the data attributes
 *  stay for the page styles that select on them (shell.css). */
export function Button({
  variant = 'secondary', size = 'md', icon, loading, className, children, type = 'button', ref, ...rest
}: ButtonProps) {
  const baseSize: BaseSize = icon ? (size === 'sm' ? 'icon-sm' : 'icon') : size;
  return (
    <BaseButton
      ref={ref}
      type={type}
      variant={variant}
      size={baseSize}
      loading={loading}
      className={cx('ui-btn', hitArea(variant, size), className)}
      data-variant={variant}
      data-size={size}
      data-icon={icon ? '' : undefined}
      {...rest}
    >
      {children}
    </BaseButton>
  );
}

/** Three square cells, one brighter in turn. Never a spinning ring. */
export function Loader({ size = 'sm', label }: { size?: 'sm' | 'md'; label?: string }) {
  return (
    <span className="ui-loader" data-size={size} role={label ? 'status' : undefined} aria-hidden={label ? undefined : true}>
      <span /><span /><span />
      {label && <span className="ui-sr">{label}</span>}
    </span>
  );
}

export type SegmentOption = { value: string; label: ReactNode; disabled?: boolean };

/** A segmented control: radios, so arrow keys move the selection and the group has one tab stop. */
export function Segmented({
  name, label, options, value, onChange, className,
}: {
  name: string;
  /** Accessible name of the group. */
  label: string;
  options: SegmentOption[];
  value: string;
  onChange: (value: string) => void;
  className?: string;
}) {
  return (
    <RadioGroupPrimitive aria-label={label} name={name} value={value} onValueChange={v => onChange(String(v))}
      render={<SegmentedControl className={cx('ui-segmented', className)} />}>
      {options.map(o => (
        <RadioPrimitive.Root key={o.value} value={o.value} disabled={o.disabled} nativeButton
          render={<SegmentedControlItem className="ui-segment" />}>
          {o.label}
        </RadioPrimitive.Root>
      ))}
    </RadioGroupPrimitive>
  );
}
