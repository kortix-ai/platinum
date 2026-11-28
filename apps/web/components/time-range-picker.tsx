'use client';

// One time-range control for every page that filters by time: a trigger that names the range, a menu of presets in
// groups (the chosen one checked), and, where the page's API takes a start and an end, "Custom range…" opening a
// two-month calendar. Pages keep their own preset keys; this only shows them and reports the choice.

import { CalendarBlank, CaretDown } from '@phosphor-icons/react';
import { useState } from 'react';
import type { DateRange } from '@daypicker/react';
import { Calendar } from '@/components/base/calendar';
import { MenuRadioGroup as BaseRadioGroup, MenuRadioItem as BaseRadioItem } from '@/components/base/menu';
import { Button } from '@/components/ui/button';
import { Menu, MenuContent, MenuSeparator, MenuTrigger } from '@/components/ui/menu';
import { Dialog, DialogContent } from '@/components/ui/overlay';

export type RangePreset = { key: string; label: string };
/** A preset's key, or a custom range in epoch milliseconds. */
export type RangeValue = string | { from: number; to: number };

const DAY = 86_400_000;
const CUSTOM = '__custom';
const dayStart = (t: number) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
const short = (t: number) => new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

/** The trigger's words for a custom range: "Nov 19", or "Nov 19 – Nov 25". */
export function customLabel(from: number, to: number): string {
  const a = short(from), b = short(to - 1);
  return a === b ? a : `${a} – ${b}`;
}

/**
 * A custom range from two picked days: the start of the first to the end of the last, never past now, and never
 * longer than `maxDays` (the start moves up to fit).
 */
export function rangeFromDays(fromDay: Date, toDay: Date, { now = Date.now(), maxDays }: { now?: number; maxDays?: number } = {}) {
  const from = dayStart(fromDay.getTime());
  const to = Math.min(dayStart(toDay.getTime()) + DAY, now);
  return { from: maxDays ? Math.max(from, to - maxDays * DAY) : from, to };
}

export function TimeRangePicker({
  groups, value, onChange, custom = false, maxDays, ariaLabel = 'Time range', className,
}: {
  groups: RangePreset[][];
  value: RangeValue;
  onChange: (v: RangeValue) => void;
  /** Offer "Custom range…": only where the API takes a start and an end. */
  custom?: boolean;
  /** The longest custom range the API allows, in days. */
  maxDays?: number;
  ariaLabel?: string;
  className?: string;
}) {
  const [dialog, setDialog] = useState(false);
  const [draft, setDraft] = useState<DateRange | undefined>();
  const isCustom = typeof value === 'object';
  const preset = isCustom ? null : groups.flat().find((p) => p.key === value);
  const label = isCustom ? customLabel(value.from, value.to) : preset?.label ?? 'Pick a range';

  const openCustom = () => {
    // Start from what is shown: the custom range itself, or the last week ending today.
    const to = isCustom ? new Date(value.to - 1) : new Date();
    const from = isCustom ? new Date(value.from) : new Date(Date.now() - 6 * DAY);
    setDraft({ from, to });
    setDialog(true);
  };
  const apply = () => {
    if (!draft?.from) return;
    onChange(rangeFromDays(draft.from, draft.to ?? draft.from, { maxDays }));
    setDialog(false);
  };

  return (
    <>
      <Menu>
        <MenuTrigger asChild>
          <Button variant="secondary" className={['pt-range-trigger', className].filter(Boolean).join(' ')} aria-label={`${ariaLabel}: ${label}`}>
            <CalendarBlank size={16} aria-hidden />
            <span className="tabular-nums">{label}</span>
            <CaretDown size={12} aria-hidden className="pt-range-caret" />
          </Button>
        </MenuTrigger>
        <MenuContent align="end" className="pt-range-menu">
          <BaseRadioGroup value={isCustom ? CUSTOM : value} onValueChange={(k: string) => { if (k !== CUSTOM) onChange(k); }}>
            {groups.map((g, i) => [
              i > 0 ? <MenuSeparator key={`s${i}`} /> : null,
              ...g.map((p) => <BaseRadioItem key={p.key} value={p.key}>{p.label}</BaseRadioItem>),
            ])}
            {custom && <MenuSeparator />}
            {/* Picking it again reopens the calendar on the range in use. */}
            {custom && <BaseRadioItem value={CUSTOM} closeOnClick onClick={openCustom}>Custom range…</BaseRadioItem>}
          </BaseRadioGroup>
        </MenuContent>
      </Menu>
      {custom && (
        <Dialog open={dialog} onOpenChange={setDialog}>
          <DialogContent
            title="Custom range"
            description={maxDays ? `Pick a start and an end day, up to ${maxDays} days apart.` : 'Pick a start and an end day.'}
            className="pt-range-dialog max-w-[600px]"
            actions={<>
              <Button variant="secondary" onClick={() => setDialog(false)}>Cancel</Button>
              <Button variant="accent" onClick={apply} disabled={!draft?.from}>Apply</Button>
            </>}
          >
            <Calendar
              mode="range"
              numberOfMonths={2}
              selected={draft}
              onSelect={setDraft}
              defaultMonth={new Date((draft?.to ?? new Date()).getFullYear(), (draft?.to ?? new Date()).getMonth() - 1, 1)}
              disabled={{ after: new Date() }}
              max={maxDays ? maxDays - 1 : undefined}
              className="pt-range-cal"
            />
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
