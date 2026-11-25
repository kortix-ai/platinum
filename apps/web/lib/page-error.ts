// A page's failure is reported once, as a toast, never also as an alert above its table. The dashboard's api client
// already toasts a failed call unless it was made { quiet: true } (it marks the error `toasted`); this toasts the rest.
// The same text again within a minute (a poll failing every few seconds) does not toast again.
import { toast } from '@/lib/toast';

let last = { text: '', at: 0 };

export function reportPageError(e: unknown, text: string): string {
  const toasted = !!(e && typeof e === 'object' && (e as { toasted?: boolean }).toasted);
  const now = Date.now();
  if (text && !toasted && !(text === last.text && now - last.at < 60_000)) {
    toast.error(text);
    last = { text, at: now };
  }
  return text;
}
