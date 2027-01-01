'use client';

// Mounts the app's one toast region (components/base/toast.tsx). lib/toast's toast.info / success / error feed it.
import { ToastProvider } from '@/components/base/toast';

export function ToastHost() {
  return <ToastProvider position="bottom-right" />;
}
