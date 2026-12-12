'use client';

// Text fields. <Field> owns the label, help text and error and wires them to the control by id
// (aria-describedby, aria-invalid), so a control never needs to know which of them exist.

import { CaretDown as ChevronDown } from '@phosphor-icons/react';
import {
  cloneElement, isValidElement, useId,
  type InputHTMLAttributes, type ReactElement, type ReactNode, type Ref, type SelectHTMLAttributes, type TextareaHTMLAttributes,
} from 'react';
import { Input as BaseInput, inputClassName } from '@/components/base/input';
import { InputGroup as BaseInputGroup, InputGroupAddon, InputGroupInput } from '@/components/base/input-group';
import { Label } from '@/components/base/label';
import { Textarea as BaseTextarea } from '@/components/base/textarea';
import { cn } from '@/lib/utils';
import { cx } from './cx';

type ControlA11y = { id?: string; 'aria-describedby'?: string; 'aria-invalid'?: boolean | 'true' | 'false' };

export function Field({
  label, help, error, optional, children, className, id: given,
}: {
  label: ReactNode;
  help?: ReactNode;
  /** A sentence that says what is wrong and how to fix it. Sets aria-invalid on the control. */
  error?: ReactNode;
  optional?: boolean;
  /** One control. It receives id, aria-describedby and aria-invalid. */
  children: ReactElement<ControlA11y>;
  className?: string;
  id?: string;
}) {
  const auto = useId();
  const id = given ?? `f${auto}`;
  const helpId = help ? `${id}-help` : undefined;
  const errId = error ? `${id}-err` : undefined;
  const describedBy = [errId, helpId].filter(Boolean).join(' ') || undefined;
  const control = isValidElement(children)
    ? cloneElement(children, { id, 'aria-describedby': describedBy, 'aria-invalid': error ? true : undefined })
    : children;
  return (
    <div className={cx('ui-field', className)}>
      <Label htmlFor={id}>
        {label}{optional && <span className="ui-label-opt">optional</span>}
      </Label>
      {control}
      {error && <p id={errId} className="ui-error-text" style={{ margin: 0 }}><span className="ui-square" aria-hidden />{error}</p>}
      {help && <p id={helpId} className="ui-help" style={{ margin: 0 }}>{help}</p>}
    </div>
  );
}

export function Input({ className, ref, size, ...rest }: InputHTMLAttributes<HTMLInputElement> & { ref?: Ref<HTMLInputElement> }) {
  return <BaseInput ref={ref} className={cx('ui-input', className)} size={size} {...rest} />;
}

/**
 * An input with a fixed prefix and/or suffix (a unit, a domain, an icon). The frame takes the focus ring,
 * so the addons read as part of one control. Pass the a11y props through `Field` as usual.
 */
export function InputGroup({
  prefix, suffix, invalid, disabled, className, size, ...input
}: Omit<InputHTMLAttributes<HTMLInputElement>, 'prefix'> & { prefix?: ReactNode; suffix?: ReactNode; invalid?: boolean }) {
  const bad = invalid || input['aria-invalid'] === true || input['aria-invalid'] === 'true';
  return (
    <BaseInputGroup className={cx('ui-input-group', className)} data-invalid={bad ? '' : undefined} data-disabled={disabled ? '' : undefined}>
      {prefix && <InputGroupAddon className="ui-addon" aria-hidden>{prefix}</InputGroupAddon>}
      <InputGroupInput className="ui-input" disabled={disabled} size={size} {...input} />
      {suffix && <InputGroupAddon className="ui-addon">{suffix}</InputGroupAddon>}
    </BaseInputGroup>
  );
}

export function Textarea({ className, ref, ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement> & { ref?: Ref<HTMLTextAreaElement> }) {
  return <BaseTextarea ref={ref} className={cx('ui-textarea', className)} {...rest} />;
}

/** The platform <select>: the best choice on phones and for long, plain lists. */
export function NativeSelect({ className, children, ...rest }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <span className="relative flex">
      <select className={cn(inputClassName, 'ui-native-select h-[36px] cursor-pointer appearance-none pr-[36px] read-only:bg-background read-only:text-primary', className)} {...rest}>{children}</select>
      <ChevronDown strokeWidth={1.5} aria-hidden className="pointer-events-none absolute top-1/2 right-[12px] size-[16px] -translate-y-1/2 text-muted-foreground" />
    </span>
  );
}
