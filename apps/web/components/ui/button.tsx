'use client';

import type { ButtonHTMLAttributes, MouseEvent, ReactNode, Ref } from 'react';
import { cx } from './cx';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'text' | 'danger';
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
  return size === 'sm' ? 'hit-area-y-[6px]' : 'hit-area-y-[2px]';
}

export function Button({
  variant = 'secondary', size = 'md', icon, loading, className, children, type = 'button', onClick, disabled, ref, ...rest
}: ButtonProps) {
  const block = (e: MouseEvent<HTMLButtonElement>) => {
    if (loading) { e.preventDefault(); return; }
    onClick?.(e);
  };
  return (
    <button
      ref={ref}
      type={type}
      className={cx('ui-btn', hitArea(variant, size), className)}
      data-variant={variant}
      data-size={size}
      data-icon={icon ? '' : undefined}
      data-loading={loading ? '' : undefined}
      aria-busy={loading || undefined}
      aria-disabled={loading || undefined}
      disabled={disabled}
      onClick={block}
      {...rest}
    >
      {loading && <Loader />}
      {icon && loading ? null : children}
    </button>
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

/** A segmented control: native radios, so arrow keys move the selection and the group has one tab stop. */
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
    <div role="radiogroup" aria-label={label} className={cx('ui-segmented', className)}>
      {options.map(o => (
        <label key={o.value}>
          <input type="radio" name={name} value={o.value} checked={value === o.value} disabled={o.disabled}
            onChange={() => onChange(o.value)} />
          <span className="ui-segment">{o.label}</span>
        </label>
      ))}
    </div>
  );
}
