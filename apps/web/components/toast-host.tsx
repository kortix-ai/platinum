'use client';

import { useSyncExternalStore } from 'react';

import { toastStore } from '@/lib/toast';

export function ToastHost() {
  const notifications = useSyncExternalStore(toastStore.subscribe, toastStore.getSnapshot, toastStore.getServerSnapshot);
  // z-80: above the drawer (60/61) and Modal (70), so a result raised from
  // inside a drawer is not painted behind it.
  return (
    <div
      role="region"
      aria-label="Notifications"
      className="fixed bottom-5 right-5 z-[80] flex max-w-[calc(100vw-2.5rem)] flex-col gap-4 pointer-events-none"
    >
      {notifications.map(item => (
        <div
          key={item.id}
          className={'relative pointer-events-auto frame px-3 py-2 text-[13px] max-w-md shadow-lg ' +
            (item.kind === 'error' ? 'bg-red-950/90 border-red-900 text-red-200' :
              item.kind === 'success' ? 'bg-zinc-950/90 border-brand-700 text-brand-300' :
                'bg-zinc-950/90 text-zinc-200')}
        >
          <div className="flex items-start gap-3">
            <div role="status" aria-live="polite" aria-atomic="true" className="min-w-0 flex-1 break-words">
              {item.msg}
              {item.count > 1 && <>
                <span className="sr-only">, {item.count} occurrences</span>
                <span
                  aria-hidden="true"
                  className={'absolute -top-2.5 right-2 inline-flex h-5 min-w-5 items-center justify-center border px-1.5 text-[10px] font-semibold tabular-nums ' +
                    (item.kind === 'error' ? 'border-red-900/60 bg-red-950 text-red-200' : 'border-zinc-600 bg-zinc-950 text-zinc-200')}
                >
                  {item.count}
                </span>
              </>}
            </div>
            <button
              type="button"
              aria-label={`Dismiss notification: ${item.msg}`}
              onClick={() => toastStore.dismiss(item.id)}
              className="shrink-0 text-zinc-500 hover:text-zinc-200 ml-2 focus-visible:outline focus-visible:outline-offset-2"
            >
              ×
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}
