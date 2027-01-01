'use client';

// Checkbox, radio group and switch on native inputs: the platform gives them labels, Space to toggle,
// arrow keys inside a radio group, form submission and reset for free. The input sits invisibly over the
// drawn square (and 10px past it, so the target is at least 36px) and the square follows its state.

import { useId, type ChangeEvent, type InputHTMLAttributes, type ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { Checkbox as BaseCheckbox } from '@/components/base/checkbox';
import { Radio, RadioGroup as BaseRadioGroup } from '@/components/base/radio-group';
import { Switch as BaseSwitch } from '@/components/base/switch';
import { cx } from './cx';

type Base = Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> & { label: ReactNode; help?: ReactNode };

/** The base controls report a boolean; callers of these wrappers read `event.target.checked` like a native input. */
type Change = InputHTMLAttributes<HTMLInputElement>['onChange'];
const asChange = (onChange: Change, checked: boolean, name?: string, value?: unknown) => {
  if (!onChange) return;
  const target = { checked, name, value: value == null ? 'on' : String(value), type: 'checkbox' };
  onChange({ target, currentTarget: target } as unknown as ChangeEvent<HTMLInputElement>);
};

const ROW = 'inline-flex min-h-[24px] cursor-pointer items-start gap-[10px] font-[family-name:var(--ui-sans)] text-[14px] leading-[21px] text-foreground data-disabled:cursor-not-allowed data-disabled:opacity-45';
const CONTROL = 'mt-[2px] hit-area-[10px]';

function controlProps(rest: Omit<InputHTMLAttributes<HTMLInputElement>, 'type'>) {
  const { checked, defaultChecked, onChange, name, value, required, readOnly, id, form, ...aria } = rest;
  return {
    checked: checked as boolean | undefined, defaultChecked: defaultChecked as boolean | undefined, name, value: value as string | undefined,
    required, readOnly, id, form: form as string | undefined, aria,
    onCheckedChange: (c: boolean) => asChange(onChange, c, name, value),
  };
}

export function Checkbox({ label, help, indeterminate, className, disabled, ...rest }: Base & { indeterminate?: boolean }) {
  const helpId = useId();
  const { aria, ...p } = controlProps(rest);
  return (
    <label className={cx('ui-choice', ROW, className)} data-disabled={disabled ? '' : undefined}>
      <BaseCheckbox {...p} {...(aria as object)} className={CONTROL} disabled={disabled} indeterminate={indeterminate}
        aria-describedby={help ? helpId : undefined} />
      <ChoiceText label={label} help={help} helpId={helpId} />
    </label>
  );
}

/** A bare checkbox for a table cell: the name is given by aria-label instead of a visible label. */
export function CheckboxCell({ indeterminate, disabled, ...rest }: Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> & { indeterminate?: boolean; 'aria-label': string }) {
  const { aria, ...p } = controlProps(rest);
  return <BaseCheckbox {...p} {...(aria as object)} className="hit-area-[10px] align-middle" disabled={disabled} indeterminate={indeterminate} />;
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
    <fieldset className={cx('ui-radio-group m-0 flex min-w-0 flex-col gap-[12px] border-0 p-0', className)}>
      <legend className="ui-label mb-[12px] p-0">{legend}</legend>
      <BaseRadioGroup name={name} value={value} onValueChange={v => onValueChange(String(v))} className="contents">
        {options.map(o => (
          <label key={o.value} className={cx('ui-choice', ROW)} data-disabled={o.disabled ? '' : undefined}>
            <Radio value={o.value} disabled={o.disabled} className={CONTROL}
              aria-describedby={o.help ? `${base}-${o.value}` : undefined} />
            <ChoiceText label={o.label} help={o.help} helpId={`${base}-${o.value}`} />
          </label>
        ))}
      </BaseRadioGroup>
    </fieldset>
  );
}

/** An on/off setting that applies at once. role="switch" so it is read as on/off, not checked. */
export function Switch({ label, help, className, disabled, ...rest }: Base) {
  const helpId = useId();
  const { aria, ...p } = controlProps(rest);
  return (
    <label className={cn('ui-choice ui-switch-row', ROW, 'flex items-center justify-between gap-[16px]', className)} data-disabled={disabled ? '' : undefined}>
      <ChoiceText label={label} help={help} helpId={helpId} />
      <BaseSwitch {...p} {...(aria as object)} className={CONTROL} disabled={disabled} aria-describedby={help ? helpId : undefined} />
    </label>
  );
}

function ChoiceText({ label, help, helpId }: { label: ReactNode; help?: ReactNode; helpId: string }) {
  return (
    <span className="flex flex-col">
      <span>{label}</span>
      {help && <span id={helpId} className="text-[13px] leading-[20px] text-muted-foreground">{help}</span>}
    </span>
  );
}
