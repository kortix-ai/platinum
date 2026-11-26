'use client';

// Slider, progress, skeleton, alert, badge, status. Small, stateless pieces that report state.

import { Badge as BaseBadge } from '@/components/base/badge';
import { Progress as BaseProgress, ProgressIndicator, ProgressLabel, ProgressTrack } from '@/components/base/progress';
import { Skeleton as BaseSkeleton } from '@/components/base/skeleton';
import { Slider as BaseSlider, SliderPrimitive } from '@/components/base/slider';
import { Alert as BaseAlert, AlertAction, AlertDescription, AlertMedia, AlertTitle } from '@/components/base/alert';
import { useId, type CSSProperties, type HTMLAttributes, type ReactNode } from 'react';
import { CheckCircle, Info, Warning, WarningCircle, type Icon } from '@phosphor-icons/react';
import { cx } from './cx';

export type Tone = 'ok' | 'warn' | 'danger' | 'info' | 'neutral';

/** A small square plus a word. The word carries the meaning; the colour only repeats it. */
export function Status({ tone = 'neutral', children, className }: { tone?: Tone; children: ReactNode; className?: string }) {
  return (
    <span className={cx('ui-status', className)} data-tone={tone}>
      <span className="ui-square" aria-hidden />{children}
    </span>
  );
}

export function Badge({
  tone, variant = 'solid', square, children, className, ...rest
}: { tone?: Tone; variant?: 'solid' | 'outline'; square?: boolean; children: ReactNode; className?: string } & Omit<HTMLAttributes<HTMLSpanElement>, 'children' | 'className'>) {
  const v = tone ? (variant === 'outline' ? 'tone-outline' : 'tone') : variant === 'outline' ? 'outline' : 'default';
  return (
    <BaseBadge {...rest} className={cx('ui-badge', className)} variant={v} data-tone={tone} data-variant={variant}>
      {(square ?? !!tone) && <span className="size-[6px] shrink-0 bg-(--tone,var(--ui-muted))" aria-hidden />}{children}
    </BaseBadge>
  );
}

export function Slider({
  label, value, min = 0, max = 100, step = 1, format = v => String(v), onValueChange, help, disabled, className, name,
}: {
  label: ReactNode;
  value: number;
  min?: number;
  max?: number;
  step?: number;
  /** The visible value and aria-valuetext, with its unit: "8 GiB", not "8". */
  format?: (value: number) => string;
  onValueChange: (value: number) => void;
  help?: ReactNode;
  disabled?: boolean;
  className?: string;
  name?: string;
}) {
  const id = useId();
  return (
    <div className={cx('ui-field', className)} style={{ gap: 0 }}>
      <BaseSlider
        value={value} min={min} max={max} step={step} disabled={disabled} name={name}
        onValueChange={v => onValueChange(Array.isArray(v) ? v[0] : v)}
        getAriaValueText={(_: string, v: number) => format(v)}
        aria-describedby={help ? `${id}-help` : undefined}
      >
        <div className="flex items-baseline justify-between gap-[12px]">
          <SliderPrimitive.Label className="ui-label">{label}</SliderPrimitive.Label>
          <SliderPrimitive.Value className="ui-value">{(_, values) => format(values[0])}</SliderPrimitive.Value>
        </div>
      </BaseSlider>
      {help && <p id={`${id}-help`} className="ui-help" style={{ margin: 0 }}>{help}</p>}
    </div>
  );
}

export function Progress({
  label, value, max = 100, tone, detail, className,
}: { label: ReactNode; value: number; max?: number; tone?: Tone; detail?: ReactNode; className?: string }) {
  const ratio = Math.max(0, Math.min(1, value / max));
  return (
    <BaseProgress className={cx('ui-progress', className)} value={value} max={max} data-tone={tone}
      getAriaValueText={typeof detail === 'string' ? () => detail : undefined}>
      <div className="flex items-baseline justify-between gap-[12px]">
        <ProgressLabel className="ui-label">{label}</ProgressLabel>
        <span className="ui-value">{detail ?? `${Math.round(ratio * 100)}%`}</span>
      </div>
      <ProgressTrack><ProgressIndicator /></ProgressTrack>
    </BaseProgress>
  );
}

/** A placeholder block the size of the content it stands in for. Hidden from assistive tech. */
export function Skeleton({ width = '100%', height = 16, className, style }: { width?: number | string; height?: number | string; className?: string; style?: CSSProperties }) {
  return <BaseSkeleton className={cx('ui-skeleton', className)} style={{ width, height, ...style }} />;
}

/* ── alert ───────────────────────────────────────────────────────────────────
 * The inline callout (the Kortix Callout, square): the variant is a 15% tone fill and a solid 16px glyph in the
 * tone; the title and the body stay ink, because tone-coloured type on a tone fill reads ~2:1.
 *   default → the violet accent · success → green · warning → orange · destructive → red
 * Compose it: <Alert variant="warning" title="…">body</Alert>, plus `actions` on the right, or `media` to replace
 * the glyph for a state the glyph cannot say (a spinner while loading). */

export type AlertVariant = 'default' | 'success' | 'warning' | 'destructive';

const ALERT_GLYPH: Record<AlertVariant, Icon> = {
  default: Info,
  success: CheckCircle,
  warning: Warning,
  destructive: WarningCircle,
};

/** The older tone names, still accepted: ok → success, warn → warning, danger → destructive, info → default. */
const TONE_TO_VARIANT: Record<Exclude<Tone, 'neutral'>, AlertVariant> = {
  ok: 'success', warn: 'warning', danger: 'destructive', info: 'default',
};

export function Alert({
  variant, tone, title, children, actions, media, className,
}: {
  variant?: AlertVariant;
  /** @deprecated use `variant`. */
  tone?: Exclude<Tone, 'neutral'>;
  title?: ReactNode;
  children?: ReactNode;
  /** Buttons on the right, centred on the alert. */
  actions?: ReactNode;
  /** Replaces the variant's glyph. */
  media?: ReactNode;
  className?: string;
}) {
  const v: AlertVariant = variant ?? (tone ? TONE_TO_VARIANT[tone] : 'default');
  const Glyph = ALERT_GLYPH[v];
  // destructive interrupts (role=alert); the rest wait their turn (role=status): the base Alert sets it from the variant.
  return (
    <BaseAlert variant={v} className={cx('ui-alert', className)}>
      <AlertMedia>{media ?? <Glyph weight="fill" size={16} aria-hidden />}</AlertMedia>
      {title && <AlertTitle>{title}</AlertTitle>}
      {children && <AlertDescription>{children}</AlertDescription>}
      {actions && <AlertAction>{actions}</AlertAction>}
    </BaseAlert>
  );
}
