// An app is in trouble, or out of it again (apps/alertNotify.ts sends these).
//
// Made only of what is in the alert's record, never of the time it is sent: a
// mail that is sent twice reads the same, so a provider can tell it is one.
import type { AppAlertKind } from '../../apps/schema';
import { esc, note, para, renderFrame, strong } from './layout';

export type AppAlertEmailProps = {
  kind: AppAlertKind;
  step: 'fired' | 'resolved';
  app: string;
  detail: string | null;
  firedAt: Date;
  resolvedAt: Date | null;
  /** How many alerts like it, in the last day, were not mailed. */
  untold: number;
  /** The app has a release that is live. Not while its first deploys fail. */
  serves: boolean;
  url: string;
  recipientEmail: string;
};

const RED = { color: '#ef4444', tint: '#321719', glyph: '▲' }, GREEN = { color: '#86efac', tint: '#21322a', glyph: '✓' };
const at = (d: Date) => d.toLocaleString('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }) + ' UTC';
const took = (ms: number) => { const m = Math.max(1, Math.round(ms / 60_000)), h = Math.floor(m / 60); return h ? `${h} h ${m % 60} min` : `${m} min`; };

export function renderAppAlertEmail(p: AppAlertEmailProps): { subject: string; html: string; text: string } {
  const over = p.step === 'resolved' && p.resolvedAt ? p.resolvedAt : null;
  const texts: Record<AppAlertKind, () => { subject: string; figure: string; label: string; body: [string, string]; cta: string }> = {
    deploy_failed: () => ({ subject: `A deploy of ${p.app} failed`, figure: 'Failed', label: 'deploy', body: ['A deploy of ', ` failed on ${at(p.firedAt)}. ${p.serves ? 'What was live before it still is.' : 'The app has no live release yet.'}`], cta: 'See the deploy' }),
    app_down: () => (over
      ? { subject: `${p.app} is up again`, figure: 'Up', label: 'app', body: ['', ` answers its health check again, since ${at(over)}. The alert lasted ${took(over.getTime() - p.firedAt.getTime())}.`], cta: 'Open the app' }
      : { subject: `${p.app} is down`, figure: 'Down', label: 'app', body: ['', ` does not answer its health check. The alert is from ${at(p.firedAt)}.`], cta: 'Open the app' }),
  };
  if (!Object.hasOwn(texts, p.kind)) throw new Error(`no mail is written for the alert "${p.kind}"`);
  const says = texts[p.kind]();
  const why = !over && p.detail ? `What we saw: ${p.detail}` : '';
  const more = p.untold ? `${p.untold} more like it in the last day ${p.untold === 1 ? 'was' : 'were'} not mailed: at most one goes out in 30 minutes.` : '';
  const html = renderFrame({
    subject: says.subject,
    preview: why || `${p.app}${says.body[1]}`,
    hero: { ...(over ? GREEN : RED), figure: says.figure, label: says.label },
    heading: says.subject,
    body: para(`${says.body[0]}${strong(esc(p.app))}${esc(says.body[1])}`) + (why && para(esc(why))) + (more && note(esc(more))),
    cta: { label: says.cta, url: p.url },
    footer: `Sent to ${esc(p.recipientEmail)} because you're an owner or admin of this organization. Each app's settings say what it alerts about.`,
  });
  const text = [says.subject, '', `${says.body[0]}${p.app}${says.body[1]}`, why, more, '', `${says.cta}: ${p.url}`].filter((l, i, all) => l || all[i - 1]).join('\n');
  return { subject: says.subject, html, text };
}
