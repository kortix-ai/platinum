'use client';

// Number input: a field with − and + steppers in place of the browser's spin buttons, which are tiny, unstyled and
// different in every browser. Parts: NumberInput (state) > NumberInputGroup (the bordered box) > NumberInputDecrement,
// NumberInputInput, NumberInputIncrement; NumberInputScrubber turns a label into a drag handle.
//
// Behaviour: the buttons and ArrowUp/ArrowDown step by `step` (Shift: ×10); Home/End jump to min/max; the wheel steps
// when `allowMouseWheel` and the field has focus. Typed text that cannot be a number is refused. A committed value is
// rounded to a multiple of `step` when one is given and clamped to min/max only when it comes from a stepper, a key,
// the wheel or the scrubber. Typed text is passed on exactly as typed, never silently changed: text that cannot be
// the value (not a number, outside min/max, finer than the step) is reported through the input's validity
// (setCustomValidity), so a form refuses to submit it the way it refuses a bad `<input type="number">`. While you type, the field shows what you typed and reformats on
// blur. A stepper press keeps focus in the field, so the keys keep working.
//
// NumberField is the drop-in for `<input type="number">`: the same value / onChange(e) / min / max / step props, so a
// call site swaps one element for the other. Styles: ui.css (.ui-number*).

import { Minus, Plus } from '@phosphor-icons/react';
import {
  createContext, useCallback, useContext, useEffect, useId, useRef, useState,
  type ChangeEvent, type ComponentProps, type FocusEvent, type KeyboardEvent, type MouseEvent,
  type PointerEvent, type RefObject,
} from 'react';
import { cx } from './cx';

interface NumberStore {
  allowMouseWheel: boolean;
  /** `typed`: from the keyboard text, so passed on as is (no rounding, no clamping). */
  commit: (next: number | null, typed?: boolean) => void;
  disabled?: boolean;
  formatOptions?: Intl.NumberFormatOptions;
  formatted: string;
  inputId?: string;
  inputRef: RefObject<HTMLInputElement | null>;
  invalid: boolean;
  max?: number;
  min?: number;
  readOnly?: boolean;
  setInputId: (id: string | undefined) => void;
  step: number;
  stepBy: (count: number) => void;
  /** Drops what is being typed so the field shows the value: set by the input, called by a stepper or the scrubber. */
  resetDraft: RefObject<(() => void) | null>;
  explicitStep?: number;
  /** step="any": any decimal is valid, nothing is rounded; the buttons still move by 1. */
  anyStep: boolean;
  value: number | null;
  /** Which stepper a key just pressed, for ~120 ms: the button shows its pressed state, so a keyboard step is seen. */
  pulse: 'up' | 'down' | null;
  flash: (dir: 'up' | 'down') => void;
}

const NumberInputContext = createContext<NumberStore | null>(null);
const useStore = () => {
  const store = useContext(NumberInputContext);
  if (!store) throw new Error('Number input parts must be inside NumberInput.');
  return store;
};

const toNumber = (value: number | string | null | undefined) => {
  if (value === null || value === undefined || value === '') return null;
  const next = typeof value === 'number' ? value : Number(value);
  return Number.isNaN(next) ? null : next;
};
const toStringValue = (value: number | null) => (value === null ? '' : String(value));
const clamp = (value: number, min?: number, max?: number) => {
  let next = value;
  if (min !== undefined) next = Math.max(min, next);
  if (max !== undefined) next = Math.min(max, next);
  return next;
};
/** Digits after the point, counting a JS exponent (1e-7 has 7, 1.5e-7 has 8). */
const decimalPlaces = (value: number) => {
  const [mantissa, exp] = value.toString().split('e');
  const frac = mantissa.split('.')[1]?.length ?? 0;
  return Math.max(0, frac - Number(exp ?? 0));
};
/** `value` snapped to a multiple of `step` (0, 256, 512 …): the grid people mean by a step, not one counted from min. */
const roundToStep = (value: number, step: number, how: (n: number) => number = Math.round) =>
  Number((how(value / step) * step).toFixed(decimalPlaces(step)));
/** `value` moved by `count` steps, without floating-point noise (0.1 + 0.2). */
const addSteps = (value: number, step: number, count: number) =>
  Number((value + step * count).toFixed(Math.max(decimalPlaces(value), decimalPlaces(step))));

/** The decimal separator of the text the field shows: the locale's with `formatOptions`, a dot otherwise. */
const decimalSeparator = (formatOptions?: Intl.NumberFormatOptions) =>
  formatOptions ? (new Intl.NumberFormat().formatToParts(1.1).find(p => p.type === 'decimal')?.value ?? '.') : '.';

/** Whether every character of typed text can be part of a number as the field shows it. */
const isNumberText = (text: string, formatOptions?: Intl.NumberFormatOptions) => {
  const allowed = new Set([
    ...'0123456789-−',   // both minus signs: the hyphen people type and U+2212, which some locales format with
    decimalSeparator(formatOptions),
    ...(formatOptions ? new Intl.NumberFormat(undefined, formatOptions).format(-1_234_567.891) : ''),
  ]);
  return [...text].every(c => allowed.has(c));
};

/** The text as a plain JS number literal: grouping dropped, the locale's decimal separator turned into a dot. */
const normalize = (text: string, formatOptions?: Intl.NumberFormatOptions) => {
  const decimal = decimalSeparator(formatOptions);
  return text.replaceAll('−', '-').replace(new RegExp(`[^0-9${decimal === '.' ? '\\.' : decimal}-]`, 'g'), '').split(decimal).join('.');
};

/** The number in the text, or NaN while it holds no digit to read (or holds two decimal points). */
const parseNumber = (text: string, formatOptions?: Intl.NumberFormatOptions) => {
  const plain = normalize(text, formatOptions);
  const parsed = /\d/.test(plain) ? Number(plain) : Number.NaN;
  return formatOptions?.style === 'percent' ? parsed / 100 : parsed;   // a percent field shows 0.25 as 25%
};

/* ── root ─────────────────────────────────────────────────────────────────── */

export interface NumberInputProps extends Omit<ComponentProps<'div'>, 'defaultValue' | 'onChange'> {
  allowMouseWheel?: boolean;
  defaultValue?: number | string;
  disabled?: boolean;
  formatOptions?: Intl.NumberFormatOptions;
  invalid?: boolean;
  max?: number | string;
  min?: number | string;
  onValueChange?: (details: { value: string }) => void;
  readOnly?: boolean;
  size?: 'sm' | 'md';
  /** How far a button, an arrow key or the wheel moves the value. When set, a value is also rounded to it. Default 1. */
  step?: number | string;
  value?: number | string | null;
}

export function NumberInput(props: NumberInputProps) {
  const {
    allowMouseWheel = false, className, defaultValue, disabled, formatOptions, invalid = false,
    max: maxProp, min: minProp, onValueChange, readOnly, size = 'md', step: stepProp, value, ...rest
  } = props;
  const min = toNumber(minProp) ?? undefined;
  const max = toNumber(maxProp) ?? undefined;
  const anyStep = stepProp === 'any';
  const explicitStep = anyStep ? undefined : toNumber(stepProp) ?? undefined;
  const step = explicitStep ?? 1;
  const controlled = value !== undefined;
  const [uncontrolled, setUncontrolled] = useState(() => toNumber(defaultValue));
  const [inputId, setInputId] = useState<string>();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const resetDraft = useRef<(() => void) | null>(null);
  const current = controlled ? toNumber(value) : uncontrolled;
  const [pulse, setPulse] = useState<'up' | 'down' | null>(null);
  const pulseTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const flash = useCallback((dir: 'up' | 'down') => {
    setPulse(dir);
    clearTimeout(pulseTimer.current);
    pulseTimer.current = setTimeout(() => setPulse(null), 120);
  }, []);
  useEffect(() => () => clearTimeout(pulseTimer.current), []);

  const commit = useCallback((next: number | null, typed = false) => {
    let resolved = next;
    if (resolved !== null && !typed) resolved = clamp(explicitStep === undefined ? resolved : roundToStep(resolved, explicitStep), min, max);
    if (resolved === current) return;
    if (!controlled) setUncontrolled(resolved);
    onValueChange?.({ value: toStringValue(resolved) });
  }, [controlled, current, max, min, onValueChange, explicitStep]);

  const stepBy = useCallback((count: number) => {
    // From empty, the first step lands on the lower limit instead of on 0 ± step.
    if (current === null) { commit(min ?? 0); return; }
    // Off the grid (320 with step 256), the first step lands on the next multiple in that direction (512 or 256).
    if (explicitStep !== undefined && current !== roundToStep(current, explicitStep)) {
      commit(addSteps(roundToStep(current, explicitStep, count > 0 ? Math.ceil : Math.floor), step, count - Math.sign(count)));
      return;
    }
    commit(addSteps(current, step, count));
  }, [commit, current, explicitStep, min, step]);

  const formatted = formatOptions && current !== null
    ? new Intl.NumberFormat(undefined, formatOptions).format(current)
    : toStringValue(current);

  return (
    <NumberInputContext.Provider value={{
      allowMouseWheel, commit, disabled, formatOptions, formatted, inputId, inputRef, invalid,
      max, min, readOnly, setInputId, step, explicitStep, anyStep, stepBy, resetDraft, value: current, pulse, flash,
    }}>
      <div className={cx('ui-number', className)} data-disabled={disabled || undefined}
        data-invalid={invalid || undefined} data-size={size} {...rest} />
    </NumberInputContext.Provider>
  );
}

/* ── parts ────────────────────────────────────────────────────────────────── */

export function NumberInputGroup({ className, ...rest }: ComponentProps<'div'>) {
  const store = useStore();
  return <div className={cx('ui-number-group', className)} data-disabled={store.disabled || undefined} {...rest} />;
}

/** A mouse press on a stepper keeps focus in the input, where the keys and the wheel work. */
function useStepperPointerDown(onPointerDown?: (event: PointerEvent<HTMLButtonElement>) => void) {
  const store = useStore();
  return (event: PointerEvent<HTMLButtonElement>) => {
    onPointerDown?.(event);
    if (event.defaultPrevented || event.pointerType !== 'mouse') return;
    event.preventDefault();
    store.inputRef.current?.focus();
  };
}

function Stepper({ direction: dir, className, children, onClick, onPointerDown, ...rest }: ComponentProps<'button'> & { direction: 1 | -1 }) {
  const store = useStore();
  const handlePointerDown = useStepperPointerDown(onPointerDown);
  const atLimit = store.value !== null && (dir < 0
    ? store.min !== undefined && store.value <= store.min
    : store.max !== undefined && store.value >= store.max);
  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    onClick?.(event);
    if (store.disabled || store.readOnly) return;
    store.resetDraft.current?.();   // the field shows the stepped value, not text typed before the press
    store.stepBy(dir);
  };
  return (
    <button type="button" tabIndex={-1} aria-controls={store.inputId} aria-label={dir < 0 ? 'Decrement' : 'Increment'}
      className={cx('ui-number-step', className)} data-dir={dir < 0 ? 'down' : 'up'}
      data-active={store.pulse === (dir < 0 ? 'down' : 'up') || undefined}
      disabled={store.disabled || store.readOnly || atLimit} {...rest}
      onClick={handleClick} onPointerDown={handlePointerDown}>
      {children ?? (dir < 0 ? <Minus size={14} strokeWidth={2} aria-hidden /> : <Plus size={14} strokeWidth={2} aria-hidden />)}
    </button>
  );
}
export const NumberInputDecrement = (props: ComponentProps<'button'>) => <Stepper direction={-1} {...props} />;
export const NumberInputIncrement = (props: ComponentProps<'button'>) => <Stepper direction={1} {...props} />;

export function NumberInputInput({ className, id, onBlur, onChange, onKeyDown, ref, ...rest }: ComponentProps<'input'>) {
  const store = useStore();
  const fallbackId = useId();
  const inputId = id ?? fallbackId;
  // What someone is typing, shown as typed until the field loses focus; null shows the value, formatted.
  const [draft, setDraft] = useState<string | null>(null);
  const { allowMouseWheel, disabled, formatOptions, inputRef, readOnly, setInputId, stepBy } = store;

  useEffect(() => {
    setInputId(inputId);
    return () => setInputId(undefined);
  }, [inputId, setInputId]);

  // A native listener: React's wheel listener is passive, so it cannot stop the page scrolling under the field.
  useEffect(() => {
    const input = inputRef.current;
    if (!(input && allowMouseWheel) || disabled || readOnly) return;
    const handleWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.deltaY === 0 || input.ownerDocument.activeElement !== input) return;
      event.preventDefault();
      setDraft(null);
      stepBy(event.deltaY < 0 ? 1 : -1);
    };
    input.addEventListener('wheel', handleWheel, { passive: false });
    return () => input.removeEventListener('wheel', handleWheel);
  }, [allowMouseWheel, disabled, inputRef, readOnly, stepBy]);

  // A value the field cannot take blocks a form submit (as a native number input's validity does) and marks the field
  // aria-invalid: text that is not a number (1.2.3, even though the value underneath has not changed), a value
  // outside min/max, or finer than the step allows (3000.5 where the step is 1, the default; step="any" takes any).
  // Being off the step's grid is not an error: with min 64 and step 256, 2048 is fine, and the steppers snap to it.
  // Precision is read from the text on screen while there is any: a caller may store a converted value (7.5 typed,
  // parseInt keeps 7), and the field must not call 7.5 valid because the value underneath is 7.
  // `kind` sorts the error: 'input' (not a number, too precise) is always refused; 'range' blocks a native form submit
  // like a native input does, while reportInvalidFields leaves it to the API by default (a plan can allow more).
  const { value: current, min, max, step } = store;
  const typed = draft !== null && draft.trim() !== '' ? normalize(draft, formatOptions) : null;
  const places = typed !== null ? (typed.split('.')[1]?.length ?? 0) : current !== null ? decimalPlaces(current) : 0;
  let message = '';
  let kind: 'input' | 'range' | undefined;
  if (typed !== null && Number.isNaN(Number(typed))) { message = 'Enter a number.'; kind = 'input'; }
  else if (!formatOptions && !store.anyStep && places > decimalPlaces(step)) {
    message = decimalPlaces(step) ? `Use at most ${decimalPlaces(step)} decimal places.` : 'Enter a whole number.';
    kind = 'input';
  } else if (current !== null) {
    if (min !== undefined && current < min) message = `Value must be greater than or equal to ${min}.`;
    else if (max !== undefined && current > max) message = `Value must be less than or equal to ${max}.`;
    if (message) kind = 'range';
  }
  useEffect(() => { inputRef.current?.setCustomValidity(message); }, [inputRef, message]);
  useEffect(() => { store.resetDraft.current = () => setDraft(null); }, [store.resetDraft]);

  const setRef = useCallback((node: HTMLInputElement | null) => {
    inputRef.current = node;
    if (typeof ref === 'function') ref(node);
    else if (ref) (ref as { current: HTMLInputElement | null }).current = node;
  }, [inputRef, ref]);

  const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
    onChange?.(event);
    const text = event.target.value;
    if (!isNumberText(text, formatOptions)) return;   // refused: the field keeps what it had
    setDraft(text);
    if (text.trim() === '') { store.commit(null); return; }
    const parsed = parseNumber(text, formatOptions);
    if (!Number.isNaN(parsed)) store.commit(parsed, true);
  };
  // Text the field refuses stays on screen after blur: clearing it would show the previous value as if it were valid,
  // and a submit right after would send that.
  const handleBlur = (event: FocusEvent<HTMLInputElement>) => { onBlur?.(event); if (kind !== 'input') setDraft(null); };
  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    onKeyDown?.(event);
    if (event.defaultPrevented || disabled || readOnly) return;
    // ↑/↓ and + / − step the value (Shift + arrow: 10 steps), and the matching stepper flashes. A minus still types a
    // sign where one can go: a field that allows negatives, empty or with the caret at the start.
    const input = event.currentTarget;
    const signSlot = (store.min === undefined || store.min < 0)
      && (input.value === '' || (input.selectionStart === 0 && !/^[-−]/.test(input.value)));
    const dir = event.key === 'ArrowUp' || event.key === '+' || event.key === '=' ? 1
      : event.key === 'ArrowDown' || ((event.key === '-' || event.key === '_') && !signSlot) ? -1
      : 0;
    if (dir && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      setDraft(null);
      // ×10 only with Shift + arrow: on most layouts "+" is itself a Shift key, so it would always jump by 10.
      stepBy(dir * (event.shiftKey && event.key.startsWith('Arrow') ? 10 : 1));
      store.flash(dir > 0 ? 'up' : 'down');
      return;
    }
    // Home and End jump to a limit when there is one, and move the caret when there isn't.
    const limit = event.key === 'Home' ? store.min : event.key === 'End' ? store.max : undefined;
    if (limit !== undefined) { event.preventDefault(); setDraft(null); store.commit(limit); }
    else if (event.key === 'Enter') setDraft(null);
  };

  return (
    <input aria-invalid={store.invalid || !!message || undefined} data-invalid-kind={kind} aria-roledescription="Number field"
      className={cx('ui-number-input', className)} disabled={disabled} id={inputId} inputMode="decimal"
      readOnly={readOnly} ref={setRef} value={draft ?? store.formatted} autoComplete="off" spellCheck={false}
      {...rest} onBlur={handleBlur} onChange={handleChange} onKeyDown={handleKeyDown} />
  );
}

/** A label you drag sideways to change the value: 8px per step. */
export function NumberInputScrubber({ className, children, ...rest }: ComponentProps<'span'>) {
  const store = useStore();
  const origin = useRef<{ value: number; x: number } | null>(null);
  return (
    <span className={cx('ui-number-scrub', className)}
      onPointerDown={(e) => {
        if (store.value === null || store.disabled || store.readOnly) return;
        origin.current = { value: store.value, x: e.clientX };
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        if (!origin.current) return;
        store.resetDraft.current?.();
        store.commit(addSteps(origin.current.value, store.step, Math.round((e.clientX - origin.current.x) / 8)));
      }}
      onPointerUp={() => { origin.current = null; }}
      {...rest}>
      <label htmlFor={store.inputId} className="ui-label">{children}</label>
    </span>
  );
}

/* ── drop-in for <input type="number"> ────────────────────────────────────── */

type NativeLike = Omit<ComponentProps<'input'>, 'value' | 'onChange' | 'min' | 'max' | 'step' | 'size' | 'type'> & {
  value?: number | string | null;
  /** Called like a native input's onChange: `e.target.value` is the new value as a string ('' when empty). */
  onChange?: (event: { target: { value: string }; currentTarget: { value: string } }) => void;
  min?: number | string;
  max?: number | string;
  step?: number | string;
  size?: 'sm' | 'md';
  invalid?: boolean;
  allowMouseWheel?: boolean;
  /** Text before the value inside the box, such as "$". The value then aligns left, after it. */
  prefix?: React.ReactNode;
  /** On the outer box (width, margins). The legacy `input` / `input-error` classes are read, not applied. */
  className?: string;
  style?: React.CSSProperties;
};

/** A native input's min / max / step arrive as strings ("1", "128") as often as numbers. */
const num = (v: number | string | undefined) => (v === undefined || v === '' || Number.isNaN(Number(v)) ? undefined : Number(v));
/** step="any" passes through as is; anything else as a number. */
const stepOf = (v: number | string | undefined) => (v === 'any' ? 'any' : num(v));

/** `<input type="number">` with steppers: same props, so swapping one for the other changes no logic. */
export function NumberField({
  value, onChange, min, max, step, size, invalid, allowMouseWheel, prefix, className = '', style, disabled, readOnly, ...inputProps
}: NativeLike) {
  const classes = className.split(/\s+/).filter(Boolean);
  const isInvalid = invalid || classes.includes('input-error');
  const outer = classes.filter(c => c !== 'input' && c !== 'input-error').join(' ');
  return (
    <NumberInput value={value ?? ''} min={num(min)} max={num(max)} step={stepOf(step)} size={size} invalid={isInvalid}
      allowMouseWheel={allowMouseWheel} disabled={disabled} readOnly={readOnly} className={outer} style={style}
      onValueChange={({ value: v }) => onChange?.({ target: { value: v }, currentTarget: { value: v } })}>
      <NumberInputGroup data-prefix={prefix ? '' : undefined}>
        <NumberInputDecrement />
        {prefix && <span className="ui-number-prefix" aria-hidden>{prefix}</span>}
        <NumberInputInput {...inputProps} />
        <NumberInputIncrement />
      </NumberInputGroup>
    </NumberInput>
  );
}

/** For a handler that is not a form submit (a button's onClick): reports the first field under `root` whose text is
 *  not a usable number (not a number, or finer than its step) and returns true when there is one, so the caller stops.
 *  Out-of-range values are left to the API unless `range` is set: the field limits are a guide, and a plan or an
 *  existing resource can sit above them (a 200 GiB root disk, a stored 0 that means "use the default"). */
export function reportInvalidFields(root: Element | null | undefined, { range = false } = {}): boolean {
  const bad = [...(root?.querySelectorAll('input') ?? [])].find(i =>
    !i.checkValidity() && (range || i.getAttribute('data-invalid-kind') !== 'range'));
  if (!bad) return false;
  bad.reportValidity();
  bad.focus();
  return true;
}
