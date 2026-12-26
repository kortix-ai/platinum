'use client';

// The GPU half of the New sandbox form: CPU or GPU first, then the model, how many, and a size that follows the count.
// What may be picked is lib/gpu-offer.ts; the form (spawn-sandbox-modal.tsx) owns the state.

import { useState, type ReactNode } from 'react';
import { Cpu, GraphicsCard, Warning } from '@phosphor-icons/react';
import { GPU_COUNTS, type GpuLine, type GpuOffer, type GpuPick, type UsdRange } from '@/lib/gpu-offer';
import { NvidiaLogo } from './gpu';

const label = 'text-[11px] uppercase tracking-wider text-zinc-500';
const usd = (n: number) => '$' + n.toFixed(2);
const usdRange = (r: UsdRange) => (usd(r.min) === usd(r.max) ? usd(r.min) : `${usd(r.min)}–${r.max.toFixed(2)}`);

export function ComputeSwitch({ gpu, onChange }: { gpu: boolean; onChange: (gpu: boolean) => void }) {
  return (
    <div className="gpu-seg gpu-seg-lg" role="group" aria-label="Compute type">
      <button type="button" aria-pressed={!gpu} onClick={() => gpu && onChange(false)}><Cpu size={18} aria-hidden />CPU</button>
      <button type="button" aria-pressed={gpu} onClick={() => !gpu && onChange(true)}><GraphicsCard size={18} aria-hidden />GPU</button>
    </div>
  );
}

export function GpuPicker({ offer, picked, onPick, size, suggestion, problem, children }: {
  offer: GpuOffer; picked: { line: GpuLine; count: number } | null; onPick: (pick: GpuPick) => void;
  /** The size in words; `children` are its fields, shown once "Edit size" is pressed. */
  size: string; children: ReactNode;
  /** A bigger size that suits this many GPUs, taken only when it is pressed. */
  suggestion: { size: string; use: () => void } | null;
  /** Why this size cannot be created, or ''. */
  problem: string;
}) {
  const [edit, setEdit] = useState(false);
  const priced = offer.lines.some((l) => l.usdHour != null);
  const whyNot = (n: number) => (offer.left != null && n > offer.left ? `Your organization has ${offer.left} of ${offer.cap} GPUs left` : 'Not enough free GPUs of this model');
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-2">
        <span className={label}>Model</span>
        {offer.loading && <span className="skeleton block" style={{ width: '100%', height: 44 }} role="status" aria-label="Loading GPUs" />}
        {offer.message && <div className="gpu-msg" role="status"><Warning size={14} aria-hidden /><span>{offer.message}</span></div>}
        {offer.lines.length > 0 && (
          <div className="gpu-lines" role="group" aria-label="GPU model" data-unpriced={priced ? undefined : ''}>
            {offer.lines.map((l) => (
              <button key={l.type ?? 'any'} type="button" className="gpu-line" aria-pressed={picked?.line === l} disabled={l.max === 0}
                onClick={() => onPick({ type: l.type, count: picked?.count ?? 1 })}>
                <i className="gpu-radio" aria-hidden />
                <NvidiaLogo />
                <span className="gpu-row"><span className="gpu-name">{l.name}</span>{l.vramGb && <span className="gpu-muted whitespace-nowrap">{l.vramGb} GB</span>}</span>
                <span className="gpu-muted text-right">{l.free == null ? '' : l.free ? `${l.free} free` : 'Sold out'}</span>
                {priced && <span className="gpu-price text-right">{l.usdHour == null ? <span className="gpu-muted" title="Price not set">—</span>
                  : l.usdHour.min === l.usdHour.max ? <>{usd(l.usdHour.min)}<span className="gpu-muted">/hr</span></>
                    : <span title="Per hour. The price depends on the board you get.">{usdRange(l.usdHour)}</span>}</span>}
              </button>
            ))}
          </div>
        )}
      </div>
      {picked && (
        <>
          <div className="flex flex-col gap-1">
            <span className={label}>How many</span>
            <div className="gpu-seg" role="group" aria-label="Number of GPUs">
              {GPU_COUNTS.filter((n) => offer.cap == null || n <= offer.cap).map((n) => (
                <button key={n} type="button" aria-pressed={picked.count === n} disabled={n > picked.line.max}
                  title={n > picked.line.max ? whyNot(n) : undefined} onClick={() => onPick({ type: picked.line.type, count: n })}>{n}</button>
              ))}
            </div>
          </div>
          {edit ? children : (
            <div className="gpu-row justify-between">
              <span className="gpu-price">{size}</span>
              <button type="button" className="gpu-link" onClick={() => setEdit(true)}>Edit size</button>
            </div>
          )}
          {suggestion && (
            <div className="gpu-row justify-between">
              <span className="gpu-muted">{`Suggested for ${picked.count} GPU${picked.count > 1 ? 's' : ''}: ${suggestion.size}`}</span>
              <button type="button" className="gpu-link" onClick={suggestion.use}>Use</button>
            </div>
          )}
          {problem && <div className="gpu-msg" role="alert"><Warning size={14} aria-hidden /><span>{problem}</span></div>}
        </>
      )}
    </div>
  );
}

/** The footer's running total: the sandbox and its GPUs. `gpu` null: they have no price yet. */
export function HourTotal({ base, gpu, gpus }: { base: number; gpu: UsdRange | null; gpus: number }) {
  if (gpu && !Number.isFinite(base)) return null;
  return (
    <span className="gpu-foot">
      {!gpu ? <span className="gpu-muted">GPU price not set</span>
        : <><span className="gpu-total">{usdRange({ min: base + gpu.min * gpus, max: base + gpu.max * gpus })}</span><span className="gpu-muted">per hour</span></>}
    </span>
  );
}
