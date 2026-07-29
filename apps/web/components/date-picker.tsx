'use client';

// Platinum date picker — the ONE date/time chooser for dashboard + admin.
//
// Why it exists: every native <input type="date"> / type="datetime-local"
// renders the browser's own calendar, which ignores our type scale, our
// hairline chrome, our sharp edges and our light/dark ramp — and looks
// different on every OS. This is a hand-built calendar in the platinum
// language: mono tabular numerals, 1px borders, radius 0, filled platinum
// selection, tracked uppercase micro-labels.
//
// DROP-IN CONTRACT — the value strings are byte-identical to what the native
// inputs emit, so callers keep their existing parse/serialize code:
//     withTime=false → '' | 'YYYY-MM-DD'         (native type="date")
//     withTime=true  → '' | 'YYYY-MM-DDTHH:mm'   (native type="datetime-local")
// The only call-site change is the handler shape: onChange receives the string
// directly instead of a change event (`v => setX(v)`, not `e => setX(e.target.value)`).
// That contract, and all the local-time date math behind it, lives in
// lib/date-value.ts so it can be unit-tested without React — see
// test/date-value.test.mjs.
//
// The popover is portalled to <body> with fixed positioning (same reason as the
// dashboard's RowMenu: an in-flow absolute panel gets clipped by any
// `overflow-x-auto` ancestor, and drawers/modals create their own stacking
// contexts). Because a portal escapes the app's `.pt-light` wrapper, the theme
// class is re-applied on the portal root — see lightAncestor().

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  DOW_ABBR, DOW_MICRO, MONTHS, MONTHS_ABBR,
  addDays, addMonths, clampIntoBounds, dateFromStr, dateStr, dayBlocked,
  formatValue, monthMatrix, parseValue, timeStr,
  type DateParts,
} from '@/lib/date-value';

const p2 = (n: number) => String(n).padStart(2, '0');

// ── theming across the portal boundary ───────────────────────────────────────
//
// `.pt-light` lives on a <div> inside the SPA, not on <html>, and it works by
// redeclaring the --color-zinc-* ramp for its subtree. A portal to <body> is
// outside that subtree, so the panel would render dark on a light dashboard.
// Walk up from the trigger and mirror the class onto the portal root.
function lightAncestor(el: Element | null): boolean {
  try { return !!el?.closest('.pt-light'); } catch { return false; }
}

// ── icons — hand-rolled at lucide's 24-box / 1.5 stroke so the picker carries
// no icon dependency into the dashboard bundle ───────────────────────────────

const svgBase = {
  viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
  strokeWidth: 1.5, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const,
  'aria-hidden': true, focusable: false,
};

const CalIcon = ({ size = 14 }: { size?: number }) => (
  <svg {...svgBase} width={size} height={size}>
    <rect x="3" y="5" width="18" height="16" />
    <path d="M3 10h18M8 3v4M16 3v4" />
  </svg>
);

const ChevIcon = ({ dir, size = 14 }: { dir: 'left' | 'right'; size?: number }) => (
  <svg {...svgBase} width={size} height={size}>
    <path d={dir === 'left' ? 'M15 5l-7 7 7 7' : 'M9 5l7 7-7 7'} />
  </svg>
);

// ── public API ───────────────────────────────────────────────────────────────

export interface DatePickerPreset {
  label: string;
  /** Offset in days from today. 0 = today. Mutually exclusive with `value`. */
  days?: number;
  /** Explicit value in the component's own format. Wins over `days`. */
  value?: string;
}

export interface DatePickerProps {
  /** '' | 'YYYY-MM-DD' — or 'YYYY-MM-DDTHH:mm' when withTime. */
  value: string;
  /** Receives the next value string (never an event). '' when cleared. */
  onChange: (value: string) => void;
  /** Adds an HH:mm segment and switches the emitted format to datetime-local. */
  withTime?: boolean;
  /** Inclusive bounds. Date-only bounds are accepted even when withTime. */
  min?: string;
  max?: string;
  placeholder?: string;
  disabled?: boolean;
  /** Show the ✕ that empties the field. Default true. */
  clearable?: boolean;
  /** Quick-pick chips above the footer. */
  presets?: DatePickerPreset[];
  /** Red border + red focus ring, matching `.input-error`. */
  error?: boolean;
  /** Which edge of the trigger the panel aligns to. Default 'start'. */
  align?: 'start' | 'end';
  /** 0 = Sunday, 1 = Monday. Default 1 (ISO). */
  weekStartsOn?: 0 | 1;
  /**
   * Inline variant for table-row editors: drops the weekday tail and tightens
   * the icon so the control fits a narrow cell. Height still floors at --ctl-h
   * (see .dp-trigger), matching what a native date input does in the same row —
   * so pass the caller's font/padding classes via className, not a height.
   */
  compact?: boolean;
  /** Applied to the trigger, which stands in for the &lt;input&gt; being replaced. */
  className?: string;
  id?: string;
  /** Emits a hidden input so native form serialization still sees the value. */
  name?: string;
  'aria-label'?: string;
  'aria-describedby'?: string;
  autoFocus?: boolean;
}

/** Convenience alias for the datetime-local shape. */
export function DateTimePicker(props: Omit<DatePickerProps, 'withTime'>) {
  return <DatePicker {...props} withTime />;
}

export function DatePicker({
  value,
  onChange,
  withTime = false,
  min,
  max,
  placeholder,
  disabled = false,
  clearable = true,
  presets,
  error = false,
  align = 'start',
  weekStartsOn = 1,
  compact = false,
  className = '',
  id,
  name,
  'aria-label': ariaLabel,
  'aria-describedby': ariaDescribedBy,
  autoFocus = false,
}: DatePickerProps) {
  const parsed = useMemo(() => parseValue(value), [value]);
  const minP = useMemo(() => parseValue(min), [min]);
  const maxP = useMemo(() => parseValue(max), [max]);

  const [open, setOpen] = useState(false);
  const [light, setLight] = useState(false);
  // fixed-viewport placement; null until measured so the first paint can't flash
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  // 'day' | 'month' | 'year' — the body swaps in place at a fixed panel WIDTH.
  // Height does differ per view (the weekday row, the presets row and the year
  // pager are not all present at once), so the placement effect re-measures on
  // every view change rather than assuming a constant footprint.
  const [view, setView] = useState<'day' | 'month' | 'year'>('day');
  // First of the displayed month, as 'YYYY-MM-DD'.
  const [cursor, setCursor] = useState(() => {
    const base = parsed?.date || dateStr(new Date());
    return base.slice(0, 8) + '01';
  });
  // Roving-focus day for keyboard nav.
  const [focusDate, setFocusDate] = useState(() => parsed?.date || dateStr(new Date()));
  // Decade page for the year view.
  const [yearPage, setYearPage] = useState(0);

  const btnRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);
  // Set while a keystroke moved focusDate, so the effect knows to pull DOM focus
  // along. Pointer selection must NOT steal focus back into the grid.
  const focusFromKey = useRef(false);

  const today = dateStr(new Date());
  const selDate = parsed?.date || '';
  const selTime = withTime ? (parsed?.time || '00:00') : null;

  // ── emit ───────────────────────────────────────────────────────────────────

  const emit = useCallback((date: string, time?: string | null) => {
    onChange(formatValue(date, { withTime, time, min: minP, max: maxP }));
  }, [onChange, withTime, minP, maxP]);

  // ── placement (mirrors the dashboard RowMenu: flip up, clamp in) ───────────

  const place = useCallback(() => {
    const btn = btnRef.current;
    if (!btn) return;
    const b = btn.getBoundingClientRect();
    const panel = panelRef.current;
    const ph = panel ? panel.offsetHeight : 0;
    const pw = panel ? panel.offsetWidth : 276;
    const gap = 4;
    const flipUp = ph > 0 && b.bottom + gap + ph > window.innerHeight && b.top - gap - ph >= 8;
    const top = flipUp
      ? Math.max(8, b.top - gap - ph)
      : Math.min(b.bottom + gap, Math.max(8, window.innerHeight - ph - 8));
    const wanted = align === 'end' ? b.right - pw : b.left;
    const left = Math.max(8, Math.min(wanted, window.innerWidth - pw - 8));
    setPos({ top, left });
  }, [align]);

  // ── open / close plumbing ─────────────────────────────────────────────────

  const openPanel = useCallback(() => {
    if (disabled) return;
    const base = parsed?.date || clampIntoBounds(today, minP, maxP);
    setCursor(base.slice(0, 8) + '01');
    setFocusDate(base);
    setView('day');
    setYearPage(0);
    setLight(lightAncestor(btnRef.current));
    setOpen(true);
  }, [disabled, parsed, today, minP, maxP]);

  const closePanel = useCallback((refocus = true) => {
    setOpen(false);
    setPos(null);
    if (refocus) btnRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;
    place();
    const onMove = () => place();
    // CAPTURE phase + stopImmediatePropagation: the dashboard <Drawer> and other
    // hosts listen for Escape on `document` in the bubble phase. Without this,
    // one Escape would close the picker AND the drawer around it.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      closePanel();
    };
    window.addEventListener('scroll', onMove, true);
    window.addEventListener('resize', onMove);
    document.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('scroll', onMove, true);
      window.removeEventListener('resize', onMove);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open, place, closePanel]);

  // Re-measure when the body swaps view (month/year grids are a different height).
  useEffect(() => { if (open) place(); }, [open, view, place]);

  // Pull DOM focus onto the roving day, but only for keyboard movement.
  useEffect(() => {
    if (!open || view !== 'day' || !focusFromKey.current) return;
    focusFromKey.current = false;
    const cell = gridRef.current?.querySelector<HTMLElement>(`[data-day="${focusDate}"]`);
    cell?.focus();
  }, [open, view, focusDate]);

  // Focus the selected (or today's) cell when the day grid first appears, so the
  // arrow keys have somewhere to start. `focusDate` is read but deliberately NOT
  // a dependency: this fires only when the grid (re)appears. Re-running it on
  // every focusDate change would yank DOM focus back into the grid after a
  // pointer click, stealing it from the time segments in withTime mode.
  const focusDateRef = useRef(focusDate);
  focusDateRef.current = focusDate;
  useEffect(() => {
    if (!open || view !== 'day') return;
    const id = requestAnimationFrame(() => {
      const cell = gridRef.current?.querySelector<HTMLElement>(`[data-day="${focusDateRef.current}"]`);
      cell?.focus();
    });
    return () => cancelAnimationFrame(id);
  }, [open, view]);

  // Always 42 cells, so paging months never resizes the panel — see monthMatrix.
  const weeks = useMemo(() => monthMatrix(cursor, weekStartsOn), [cursor, weekStartsOn]);

  const dowOrder = useMemo(
    () => Array.from({ length: 7 }, (_, i) => (i + weekStartsOn) % 7),
    [weekStartsOn],
  );

  const cursorMonth = cursor.slice(0, 7);

  // ── keyboard nav over the grid ────────────────────────────────────────────

  const moveFocus = useCallback((next: string) => {
    focusFromKey.current = true;
    setFocusDate(next);
    if (next.slice(0, 7) !== cursorMonth) setCursor(next.slice(0, 8) + '01');
  }, [cursorMonth]);

  const onGridKeyDown = (e: React.KeyboardEvent) => {
    const k = e.key;
    let next: string | null = null;
    if (k === 'ArrowLeft') next = addDays(focusDate, -1);
    else if (k === 'ArrowRight') next = addDays(focusDate, 1);
    else if (k === 'ArrowUp') next = addDays(focusDate, -7);
    else if (k === 'ArrowDown') next = addDays(focusDate, 7);
    else if (k === 'Home') next = addDays(focusDate, -((dateFromStr(focusDate).getDay() - weekStartsOn + 7) % 7));
    else if (k === 'End') next = addDays(focusDate, 6 - ((dateFromStr(focusDate).getDay() - weekStartsOn + 7) % 7));
    else if (k === 'PageUp') next = addMonths(focusDate, e.shiftKey ? -12 : -1);
    else if (k === 'PageDown') next = addMonths(focusDate, e.shiftKey ? 12 : 1);
    else if (k === 'Enter' || k === ' ') {
      e.preventDefault();
      if (!dayBlocked(focusDate, minP, maxP)) { emit(focusDate, selTime); if (!withTime) closePanel(); }
      return;
    } else return;
    e.preventDefault();
    if (next) moveFocus(next);
  };

  // ── time segments ─────────────────────────────────────────────────────────

  const setTimePart = (which: 'h' | 'm', raw: string) => {
    const digits = raw.replace(/\D/g, '').slice(0, 2);
    const [hh, mm] = (selTime || '00:00').split(':');
    const cap = which === 'h' ? 23 : 59;
    // Keep partial input alive while typing ('' and '0' are legal intermediates);
    // only clamp once it can't grow into a valid number.
    const n = digits === '' ? 0 : Math.min(cap, parseInt(digits, 10));
    const nextTime = which === 'h' ? `${p2(n)}:${mm}` : `${hh}:${p2(n)}`;
    emit(selDate || today, nextTime);
  };

  const nudgeTime = (which: 'h' | 'm', delta: number) => {
    const [hh, mm] = (selTime || '00:00').split(':').map(Number);
    let h = hh, m = mm;
    if (which === 'h') h = (h + delta + 24) % 24;
    else m = (m + delta + 60) % 60;
    emit(selDate || today, `${p2(h)}:${p2(m)}`);
  };

  // ── trigger label ─────────────────────────────────────────────────────────
  //
  // ISO on purpose: unambiguous, sorts, and matches the mono/tabular identity
  // the rest of the app uses for machine values. The weekday tail is the human
  // affordance ISO alone lacks.
  const triggerLabel = selDate
    ? (withTime ? `${selDate} ${selTime}` : selDate)
    : (placeholder || (withTime ? 'Pick a date and time' : 'Pick a date'));
  // Dropped in withTime mode: 'YYYY-MM-DD HH:mm' plus a weekday plus the icon
  // overruns a half-width grid column and the date ellipsises, which is a worse
  // trade than losing the weekday. Same reasoning for `compact` (table cells).
  const weekday = selDate && !withTime && !compact
    ? DOW_ABBR[dateFromStr(selDate).getDay()].toUpperCase()
    : '';

  const spokenValue = selDate
    ? `${MONTHS[Number(selDate.slice(5, 7)) - 1]} ${Number(selDate.slice(8, 10))}, ${selDate.slice(0, 4)}`
      + (withTime ? ` at ${selTime}` : '')
    : 'no date selected';

  // ── panel ─────────────────────────────────────────────────────────────────

  const panel = (
    <div className={light ? 'pt-light' : undefined}>
      <div className="dp-scrim" onMouseDown={() => closePanel(false)} />
      <div
        ref={panelRef}
        className="dp-panel dlg-pop"
        role="dialog"
        aria-label={ariaLabel || (withTime ? 'Choose date and time' : 'Choose date')}
        style={pos ? { top: pos.top, left: pos.left } : { top: 0, left: 0, visibility: 'hidden' }}
      >
        <div className="dp-head">
          <button
            type="button" className="dp-nav" aria-label="Previous month"
            onClick={() => { setCursor(addMonths(cursor, -1)); setView('day'); }}
          ><ChevIcon dir="left" /></button>

          <div className="dp-title">
            <button
              type="button"
              className={'dp-title-btn' + (view === 'month' ? ' is-on' : '')}
              aria-expanded={view === 'month'}
              onClick={() => setView(v => (v === 'month' ? 'day' : 'month'))}
            >{MONTHS[Number(cursorMonth.slice(5, 7)) - 1]}</button>
            <button
              type="button"
              className={'dp-title-btn dp-title-year' + (view === 'year' ? ' is-on' : '')}
              aria-expanded={view === 'year'}
              onClick={() => { setYearPage(0); setView(v => (v === 'year' ? 'day' : 'year')); }}
            >{cursorMonth.slice(0, 4)}</button>
          </div>

          <button
            type="button" className="dp-nav" aria-label="Next month"
            onClick={() => { setCursor(addMonths(cursor, 1)); setView('day'); }}
          ><ChevIcon dir="right" /></button>
        </div>

        {/* Announce the displayed month for screen readers without duplicating
            the visible buttons into the accessibility tree twice. */}
        <span className="dp-sr" aria-live="polite">
          {MONTHS[Number(cursorMonth.slice(5, 7)) - 1]} {cursorMonth.slice(0, 4)}
        </span>

        {view === 'day' && (
          <>
            <div className="dp-dow" aria-hidden="true">
              {dowOrder.map((d, i) => <span key={i}>{DOW_MICRO[d]}</span>)}
            </div>
            <div
              ref={gridRef} className="dp-grid" role="grid"
              onKeyDown={onGridKeyDown}
            >
              {weeks.map((row, wi) => (
                <div className="dp-week" role="row" key={wi}>
                  {row.map(day => {
                    const outside = day.slice(0, 7) !== cursorMonth;
                    const blocked = dayBlocked(day, minP, maxP);
                    const isSel = day === selDate;
                    const isToday = day === today;
                    return (
                      <button
                        key={day}
                        type="button"
                        role="gridcell"
                        data-day={day}
                        className={'dp-day'
                          + (outside ? ' is-outside' : '')
                          + (isSel ? ' is-sel' : '')
                          + (isToday ? ' is-today' : '')}
                        disabled={blocked}
                        aria-selected={isSel}
                        aria-current={isToday ? 'date' : undefined}
                        aria-label={`${MONTHS[Number(day.slice(5, 7)) - 1]} ${Number(day.slice(8, 10))}, ${day.slice(0, 4)}`}
                        tabIndex={day === focusDate ? 0 : -1}
                        onFocus={() => setFocusDate(day)}
                        onClick={() => {
                          setFocusDate(day);
                          if (day.slice(0, 7) !== cursorMonth) setCursor(day.slice(0, 8) + '01');
                          emit(day, selTime);
                          // With a time segment the panel stays open so the hour
                          // can be set in the same visit; date-only is a
                          // one-decision control, so it commits and closes.
                          if (!withTime) closePanel();
                        }}
                      >{Number(day.slice(8, 10))}</button>
                    );
                  })}
                </div>
              ))}
            </div>
          </>
        )}

        {view === 'month' && (
          <div className="dp-pick dp-pick-month">
            {MONTHS_ABBR.map((mo, i) => {
              const mStr = `${cursorMonth.slice(0, 4)}-${p2(i + 1)}`;
              // Disabled only when the WHOLE month is out of bounds.
              const lastDay = new Date(Number(mStr.slice(0, 4)), i + 1, 0).getDate();
              const blocked = dayBlocked(`${mStr}-${p2(lastDay)}`, minP, null)
                || dayBlocked(`${mStr}-01`, null, maxP);
              return (
                <button
                  key={mo} type="button" disabled={blocked}
                  className={'dp-cell' + (mStr === selDate.slice(0, 7) ? ' is-sel' : '')
                    + (mStr === cursorMonth ? ' is-cursor' : '')}
                  onClick={() => { setCursor(`${mStr}-01`); setView('day'); }}
                >{mo}</button>
              );
            })}
          </div>
        )}

        {view === 'year' && (() => {
          const base = Number(cursorMonth.slice(0, 4)) + yearPage * 12;
          const years = Array.from({ length: 12 }, (_, i) => base - 4 + i);
          return (
            <div className="dp-pick dp-pick-year">
              {years.map(y => {
                const blocked = dayBlocked(`${y}-12-31`, minP, null) || dayBlocked(`${y}-01-01`, null, maxP);
                return (
                  <button
                    key={y} type="button" disabled={blocked}
                    className={'dp-cell dp-cell-year' + (String(y) === selDate.slice(0, 4) ? ' is-sel' : '')
                      + (String(y) === cursorMonth.slice(0, 4) ? ' is-cursor' : '')}
                    onClick={() => { setCursor(`${y}-${cursorMonth.slice(5, 7)}-01`); setView('day'); }}
                  >{y}</button>
                );
              })}
              <div className="dp-year-pager">
                <button type="button" className="dp-nav" aria-label="Earlier years"
                  onClick={() => setYearPage(p => p - 1)}><ChevIcon dir="left" /></button>
                <button type="button" className="dp-nav" aria-label="Later years"
                  onClick={() => setYearPage(p => p + 1)}><ChevIcon dir="right" /></button>
              </div>
            </div>
          );
        })()}

        {withTime && view === 'day' && (
          <div className="dp-time">
            <span className="dp-time-label">Time</span>
            <div className="dp-time-field">
              <input
                className="dp-seg" inputMode="numeric" maxLength={2} aria-label="Hour"
                value={(selTime || '00:00').slice(0, 2)}
                onChange={e => setTimePart('h', e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'ArrowUp') { e.preventDefault(); nudgeTime('h', 1); }
                  if (e.key === 'ArrowDown') { e.preventDefault(); nudgeTime('h', -1); }
                }}
                onFocus={e => e.currentTarget.select()}
              />
              <span className="dp-colon">:</span>
              <input
                className="dp-seg" inputMode="numeric" maxLength={2} aria-label="Minute"
                value={(selTime || '00:00').slice(3, 5)}
                onChange={e => setTimePart('m', e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'ArrowUp') { e.preventDefault(); nudgeTime('m', 5); }
                  if (e.key === 'ArrowDown') { e.preventDefault(); nudgeTime('m', -5); }
                }}
                onFocus={e => e.currentTarget.select()}
              />
            </div>
            <button
              type="button" className="dp-mini"
              onClick={() => { const n = new Date(); emit(dateStr(n), timeStr(n)); }}
            >Now</button>
          </div>
        )}

        {presets && presets.length > 0 && view === 'day' && (
          <div className="dp-presets">
            {presets.map(pr => {
              const v = pr.value ?? (pr.days != null ? addDays(today, pr.days) : '');
              const d = parseValue(v)?.date || '';
              const blocked = !d || dayBlocked(d, minP, maxP);
              return (
                <button
                  key={pr.label} type="button" className="dp-chip" disabled={blocked}
                  onClick={() => {
                    if (!d) return;
                    setCursor(d.slice(0, 8) + '01');
                    setFocusDate(d);
                    emit(d, parseValue(v)?.time || selTime);
                    if (!withTime) closePanel();
                  }}
                >{pr.label}</button>
              );
            })}
          </div>
        )}

        <div className="dp-foot">
          <button
            type="button" className="dp-mini"
            disabled={dayBlocked(today, minP, maxP)}
            onClick={() => {
              setCursor(today.slice(0, 8) + '01');
              setFocusDate(today);
              emit(today, selTime);
              if (!withTime) closePanel();
            }}
          >Today</button>
          <div className="dp-foot-right">
            {clearable && (
              <button
                type="button" className="dp-mini"
                disabled={!selDate}
                onClick={() => { onChange(''); closePanel(); }}
              >Clear</button>
            )}
            <button type="button" className="dp-mini is-strong" onClick={() => closePanel()}>Done</button>
          </div>
        </div>
      </div>
    </div>
  );

  // A Fragment, NOT a wrapper element: the trigger has to land as the very same
  // child the native <input> was, or it stops being a drop-in — a wrapper would
  // silently change how the control sizes inside the flex rows and 2-col grids
  // the existing call sites put it in.
  return (
    <>
      <button
        ref={btnRef}
        id={id}
        type="button"
        className={'input dp-trigger'
          + (compact ? ' is-compact' : '')
          + (error ? ' input-error' : '')
          + (className ? ' ' + className : '')}
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={ariaLabel}
        aria-describedby={ariaDescribedBy}
        autoFocus={autoFocus}
        data-empty={selDate ? undefined : ''}
        onClick={() => (open ? closePanel() : openPanel())}
        onKeyDown={e => {
          if (!open && (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault();
            openPanel();
          }
        }}
      >
        <span className="dp-value">{triggerLabel}</span>
        <span className="dp-trigger-right">
          {weekday && <span className="dp-dow-tag">{weekday}</span>}
          <CalIcon size={compact ? 11 : 14} />
        </span>
        <span className="dp-sr">{spokenValue}</span>
      </button>

      {/* Keeps native form serialization working for callers that pass `name`. */}
      {name && <input type="hidden" name={name} value={value || ''} readOnly />}

      {open && typeof document !== 'undefined' && createPortal(panel, document.body)}
    </>
  );
}

export default DatePicker;
