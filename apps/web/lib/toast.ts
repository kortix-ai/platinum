type ToastKind = 'info' | 'success' | 'error';
type ToastItem = { id: number; kind: ToastKind; msg: string; count: number };

const emptyItems: ToastItem[] = [];
let items = emptyItems;
let sequence = 0;
const subscribers = new Set<() => void>();
const timers = new Map<number, ReturnType<typeof setTimeout>>();
const emit = () => subscribers.forEach(notify => notify());
const getSnapshot = () => items;
const getServerSnapshot = () => emptyItems;
const subscribe = (notify: () => void) => {
  subscribers.add(notify);
  return () => { subscribers.delete(notify); };
};

function dismiss(id: number) {
  clearTimeout(timers.get(id));
  timers.delete(id);
  items = items.filter(item => item.id !== id);
  emit();
}

export const toast = {
  push(kind: ToastKind, msg: string, ttl = 4000) {
    // Group only identical messages of the same severity while still visible.
    const existing = items.find(item => item.kind === kind && item.msg === msg);
    const id = existing?.id ?? ++sequence;
    items = existing
      ? items.map(item => item.id === id ? { ...item, count: item.count + 1 } : item)
      : [...items, { id, kind, msg, count: 1 }];
    // A repeat gets its full reading time; the original timeout must not remove it.
    clearTimeout(timers.get(id));
    timers.set(id, setTimeout(() => dismiss(id), ttl));
    emit();
    return id;
  },
  info: (msg: string, ttl?: number) => toast.push('info', msg, ttl),
  success: (msg: string, ttl?: number) => toast.push('success', msg, ttl),
  error: (msg: string, ttl?: number) => toast.push('error', msg, ttl ?? 6000),
};

export const toastStore = { subscribe, getSnapshot, getServerSnapshot, dismiss };
