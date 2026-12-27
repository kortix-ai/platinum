'use client';

// The GPU mark and the "2× H100" tag, shared by every place the dashboard names a GPU.

import type { ReactNode } from 'react';
import './gpu.css';

/** NVIDIA's mark (simple-icons, CC0). Every model the platform offers is theirs (lib/gpu.ts). */
export function NvidiaLogo({ size = 16 }: { size?: number }) {
  return (
    <svg className="gpu-logo" width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M8.948 8.798v-1.43a6.7 6.7 0 0 1 .424-.018c3.922-.124 6.493 3.374 6.493 3.374s-2.774 3.851-5.75 3.851c-.398 0-.787-.062-1.158-.185v-4.346c1.528.185 1.837.857 2.747 2.385l2.04-1.714s-1.492-1.952-4-1.952a6.016 6.016 0 0 0-.796.035m0-4.735v2.138l.424-.027c5.45-.185 9.01 4.47 9.01 4.47s-4.08 4.964-8.33 4.964c-.37 0-.733-.035-1.095-.097v1.325c.3.035.61.062.91.062 3.957 0 6.82-2.023 9.593-4.408.459.371 2.34 1.263 2.73 1.652-2.633 2.208-8.772 3.984-12.253 3.984-.335 0-.653-.018-.971-.053v1.864H24V4.063zm0 10.326v1.131c-3.657-.654-4.673-4.46-4.673-4.46s1.758-1.944 4.673-2.262v1.237H8.94c-1.528-.186-2.73 1.245-2.73 1.245s.68 2.412 2.739 3.11M2.456 10.9s2.164-3.197 6.5-3.533V6.201C4.153 6.59 0 10.653 0 10.653s2.35 6.802 8.948 7.42v-1.237c-4.84-.6-6.492-5.936-6.492-5.936z" />
    </svg>
  );
}

export function GpuTag({ children }: { children: ReactNode }) {
  return <span className="gpu-tag text-zinc-300 text-[13px]"><NvidiaLogo size={14} />{children}</span>;
}

/** The GPU cell of a table row: the tag, or a dash on a row without one. */
export function GpuCell({ text }: { text: string }) {
  return text ? <GpuTag>{text}</GpuTag> : <span className="text-zinc-600">—</span>;
}

/** What a meter says of a limit, beside its aria-valuenow. It cannot read past its end, so what is over is in its text. */
export const meterValue = (used: number, cap: number) => ({
  'aria-valuemin': 0, 'aria-valuemax': cap,
  'aria-valuetext': used > cap ? `${used} of ${cap}, ${used - cap} over the limit` : `${used} of ${cap}`,
});

/** One block per GPU of a limit, filled for each in use; all of them red at the limit. */
export function GpuPips({ used, cap }: { used: number; cap: number }) {
  return (
    <span className="gpu-pips" data-hot={used >= cap ? '' : undefined} role="meter" aria-label="GPUs in use" aria-valuenow={Math.min(used, cap)} {...meterValue(used, cap)}>
      {Array.from({ length: cap }, (_, i) => <i key={i} data-on={i < used ? '' : undefined} />)}
    </span>
  );
}
