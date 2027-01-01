'use client';

// Notifications. One toast manager serves the whole app (components/base/toast.tsx); mount it once with <Toaster />
// (the dashboard mounts it through components/toast-host.tsx). Danger is announced at once and stays 8s, the rest 5s;
// duration 0 keeps a toast until it is dismissed. Hovering or focusing the region pauses the timers; F6 focuses it.
import { ToastProvider, toastManager } from '@/components/base/toast';
import type { Tone } from './feedback';

type ToastTone = Exclude<Tone, 'neutral'>;
export type ToastInput = {
  tone?: ToastTone;
  title: string;
  description?: string;
  action?: { label: string; onClick: () => void };
  /** ms; 0 keeps it until dismissed. */
  duration?: number;
};

const TYPE: Record<ToastTone, string> = { ok: 'success', warn: 'warning', danger: 'error', info: 'info' };

export function toast(input: ToastInput): string {
  const tone = input.tone ?? 'info';
  const id: string = toastManager.add({
    title: input.title,
    description: input.description,
    type: TYPE[tone],
    timeout: input.duration ?? (tone === 'danger' ? 8000 : 5000),
    priority: tone === 'danger' ? 'high' : 'low',
    actionProps: input.action && {
      children: input.action.label,
      onClick: () => { input.action!.onClick(); toastManager.close(id); },
    },
  });
  return id;
}

export function dismissToast(id: string) {
  toastManager.close(id);
}

/** Mount once. Bottom right; full width on phones. */
export function Toaster() {
  return <ToastProvider position="bottom-right" />;
}
