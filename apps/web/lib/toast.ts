// The dashboard's notifications, on the one toast manager every surface shares (components/base/toast.tsx; mounted by
// components/toast-host.tsx). toast.info / success / error(msg, ttl) keep their old shape. The same message again, while
// its toast is up, does not stack a second one: it bumps a count on the first and restarts its timer.
import { toastManager } from '@/components/base/toast';

type ToastKind = 'info' | 'success' | 'error';
const TYPE: Record<ToastKind, string> = { info: 'info', success: 'success', error: 'error' };
const open = new Map<string, { id: string; count: number }>();

function push(kind: ToastKind, msg: string, ttl = 4000): string {
  const key = `${kind}:${msg}`;
  const existing = open.get(key);
  const onClose = () => open.delete(key);
  if (existing) {
    existing.count += 1;
    toastManager.update(existing.id, { title: msg, type: TYPE[kind], timeout: ttl, data: { count: existing.count }, onClose });
    return existing.id;
  }
  const id = toastManager.add({
    title: msg, type: TYPE[kind], timeout: ttl, data: { count: 1 }, onClose,
    priority: kind === 'error' ? 'high' : 'low',
  });
  open.set(key, { id, count: 1 });
  return id;
}

export const toast = {
  push,
  info: (msg: string, ttl?: number) => push('info', msg, ttl),
  success: (msg: string, ttl?: number) => push('success', msg, ttl),
  error: (msg: string, ttl?: number) => push('error', msg, ttl ?? 6000),
  dismiss: (id: string) => toastManager.close(id),
};
