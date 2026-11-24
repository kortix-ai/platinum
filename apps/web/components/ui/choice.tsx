'use client';

// Checkbox, radio group and switch on native inputs: the platform gives them labels, Space to toggle,
// arrow keys inside a radio group, form submission and reset for free. The input sits invisibly over the
// drawn square (and 10px past it, so the target is at least 36px) and the square follows its state.

import { Check } from '@phosphor-icons/react';
import { useEffect, useId, useRef, type InputHTMLAttributes, type ReactNode } from 'react';
import { cx } from './cx';

type Base = Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> & { label: ReactNode; help?: ReactNode };

export function Checkbox({ label, help, indeterminate, className, disabled, ...rest }: Base & { indeterminate?: boolean }) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => { if (ref.current) ref.current.indeterminate = !!indeterminate; }, [indeterminate]);
  const helpId = useId();
  return (
    <label className={cx('ui-choice', className)} data-disabled={disabled ? '' : undefined}>
      <span className="ui-control">
        <input ref={ref} type="checkbox" disabled={disabled} aria-describedby={help ? helpId : undefined} {...rest} />
        <span className="ui-box" aria-hidden><Check /><span className="ui-box-bar" /></span>
      </span>
      <ChoiceText label={label} help={help} helpId={helpId} />
    </label>
  );
}

/** A bare checkbox for a table cell: the name is given by aria-label instead of a visible label. */
export function CheckboxCell({ indeterminate, ...rest }: Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> & { indeterminate?: boolean; 'aria-label': string }) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => { if (ref.current) ref.current.indeterminate = !!indeterminate; }, [indeterminate]);
  return (
    <span className="ui-control" style={{ marginTop: 0, verticalAlign: 'middle' }}>
      <input ref={ref} type="checkbox" {...rest} />
      <span className="ui-box" aria-hidden><Check /><span className="ui-box-bar" /></span>
    </span>
  );
}

export type RadioOption = { value: string; label: ReactNode; help?: ReactNode; disabled?: boolean };

export function RadioGroup({
  name, legend, options, value, onValueChange, className,
}: {
  name: string;
  legend: ReactNode;
  options: RadioOption[];
  value: string;
  onValueChange: (value: string) => void;
  className?: string;
}) {
  const base = useId();
  return (
    <fieldset className={cx('ui-radio-group', className)}>
      <legend className="ui-label">{legend}</legend>
      {options.map(o => (
        <label key={o.value} className="ui-choice" data-disabled={o.disabled ? '' : undefined}>
          <span className="ui-control">
            <input type="radio" name={name} value={o.value} checked={value === o.value} disabled={o.disabled}
              aria-describedby={o.help ? `${base}-${o.value}` : undefined} onChange={() => onValueChange(o.value)} />
            <span className="ui-box" aria-hidden><span className="ui-radio-dot" /></span>
          </span>
          <ChoiceText label={o.label} help={o.help} helpId={`${base}-${o.value}`} />
        </label>
      ))}
    </fieldset>
  );
}

/** An on/off setting that applies at once. role="switch" so it is read as on/off, not checked. */
export function Switch({ label, help, className, disabled, ...rest }: Base) {
  const helpId = useId();
  return (
    <label className={cx('ui-choice ui-switch-row', className)} data-disabled={disabled ? '' : undefined}>
      <ChoiceText label={label} help={help} helpId={helpId} />
      <span className="ui-control">
        <input type="checkbox" role="switch" disabled={disabled} aria-describedby={help ? helpId : undefined} {...rest} />
        <span className="ui-switch" aria-hidden><span className="ui-switch-thumb" /></span>
      </span>
    </label>
  );
}

function ChoiceText({ label, help, helpId }: { label: ReactNode; help?: ReactNode; helpId: string }) {
  return (
    <span className="ui-choice-text">
      <span>{label}</span>
      {help && <span id={helpId} className="ui-choice-help">{help}</span>}
    </span>
  );
}
