'use client';

import { Children, isValidElement, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { Select } from '@base-ui/react/select';
import { Check, CaretDown as ChevronDown, CaretUp as ChevronUp } from '@phosphor-icons/react';

// Keep option children and value-only handlers compatible with existing filters.
type Props = Omit<ComponentProps<'button'>, 'value' | 'defaultValue' | 'onChange'> & {
  value?: string | number;
  defaultValue?: string | number;
  onChange?: (event: { target: { value: string } }) => void;
  children: ReactNode;
};
type Option = { value?: string | number; disabled?: boolean; title?: string; children?: ReactNode };
const encode = (value: string | number) => `option:${value}`;

export function PlatinumSelect({ value, defaultValue, onChange, children, className = '', disabled, ...props }: Props) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [container, setContainer] = useState<HTMLElement | undefined>();
  const options = Children.toArray(children).filter(isValidElement<Option>);
  const selected = options.find(option => String(option.props.value ?? option.props.children) === String(value));
  const initial = defaultValue ?? options[0]?.props.value ?? '';
  return (
    <Select.Root value={value === undefined ? undefined : encode(value)} defaultValue={encode(initial)} disabled={disabled}
      onValueChange={next => { if (typeof next === 'string') onChange?.({ target: { value: next.slice('option:'.length) } }); }}
      onOpenChange={open => {
        if (open) setContainer(trigger.current?.closest<HTMLElement>('.pt-light') ?? undefined);
      }}>
      <Select.Trigger ref={trigger} className={`pt-select-trigger ${className}`} aria-label={props['aria-label'] ?? props.title} {...props}>
        <Select.Value>{() => selected?.props.children}</Select.Value>
        <Select.Icon className="pt-select-caret"><ChevronDown size={12} strokeWidth={1.5} /></Select.Icon>
      </Select.Trigger>
      <Select.Portal container={container}>
        <Select.Positioner className="z-(--z-popup)" sideOffset={4} collisionPadding={8} alignItemWithTrigger={false}>
          <Select.Popup className="pt-select-menu pt-pop-motion">
            <Select.ScrollUpArrow className="pt-select-scroll absolute inset-x-0 top-0 z-1 bg-inherit"><ChevronUp size={12} /></Select.ScrollUpArrow>
            <Select.List className="pt-select-viewport">
              {options.map(option => {
                const optionValue = String(option.props.value ?? option.props.children);
                return <Select.Item key={`${optionValue}:${String(option.props.children)}`} value={option.props.disabled ? `disabled:${optionValue}:${String(option.props.children)}` : encode(optionValue)} disabled={option.props.disabled} title={option.props.title} className="pt-select-option">
                  <Select.ItemText>{option.props.children}</Select.ItemText>
                  <Select.ItemIndicator className="pt-select-check"><Check size={13} strokeWidth={1.5} /></Select.ItemIndicator>
                </Select.Item>;
              })}
            </Select.List>
            <Select.ScrollDownArrow className="pt-select-scroll absolute inset-x-0 bottom-0 z-1 bg-inherit"><ChevronDown size={12} /></Select.ScrollDownArrow>
          </Select.Popup>
        </Select.Positioner>
      </Select.Portal>
    </Select.Root>
  );
}
