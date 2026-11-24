'use client';

// orgs → card links: the QR cards an admin makes, one per person, and who opened
// them (platinum.dev/cm/<id>; API: apps/api/src/api/cardLinksAdmin.ts).
//
// Read:  GET  /internal/admin/card-links            (every card, scans, last scan)
//        GET  /internal/admin/card-links/:id/scans  (the last 200 records of one card)
// Write: POST /internal/admin/card-links            (make one; id optional)
//        POST /internal/admin/card-links/import     (the printed cards, exact text; idempotent)
//        POST /internal/admin/card-links/:id/disable (behind a confirm; no re-enable)
//
// Modelled on the promotions panel, written as typed JSX like admin-user-agents.tsx.

import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { CaretRight as ChevronRight, CopySimple as Copy, DownloadSimple as Download, Plus, ArrowClockwise as RefreshCw } from '@phosphor-icons/react';
import { InlineError } from '@/components/inline-error';
import { BusyLabel } from '@/components/busy-label';
import {
  SCAN_ACTION_LABEL, cardLinkUrl, isPrinted, missingPrinted, printedImport, qrCode, qrSvgFile,
  type CardLinkRow, type CardScanRow,
} from '@/lib/card-links-admin';

type ApiFetch = (path: string, token: string, opts?: RequestInit) => Promise<Response>;
type Confirm = (props: { title: string; subtitle?: string; body: string; confirmLabel?: string; tone?: string }) => Promise<boolean>;

interface Props {
  token: string;
  apiFetch: ApiFetch;
  uiConfirm: Confirm;
}

const when = (v: string | null) => {
  if (!v) return '—';
  const d = new Date(v);
  return Number.isFinite(d.getTime()) ? d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';
};

async function readJson(r: Response): Promise<any> {
  return r.json().catch(() => ({}));
}

function QrImage({ url, size = 168 }: { url: string; size?: number }) {
  const qr = useMemo(() => qrCode(url), [url]);
  return (
    <svg role="img" aria-label={`QR code for ${url}`} viewBox={`0 0 ${qr.size} ${qr.size}`} width={size} height={size}
      shapeRendering="crispEdges" style={{ background: '#fff', display: 'block' }}>
      <path d={qr.path} fill="#000" />
    </svg>
  );
}

function downloadQr(id: string, url: string) {
  const blob = new Blob([qrSvgFile(url)], { type: 'image/svg+xml' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `platinum-cm-${id}.svg`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function CopyBtn({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false);
  return (
    <button type="button" className="btn-ghost" aria-label={label}
      onClick={() => { void navigator.clipboard?.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1200); }); }}>
      <Copy className="h-3 w-3" strokeWidth={1.5} />
      <span>{done ? 'copied' : 'copy'}</span>
    </button>
  );
}

function Scans({ id, token, apiFetch }: { id: string; token: string; apiFetch: ApiFetch }) {
  const [rows, setRows] = useState<CardScanRow[] | null>(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    let live = true;
    void apiFetch(`/internal/admin/card-links/${encodeURIComponent(id)}/scans`, token).then(async (r) => {
      const j = await readJson(r);
      if (!live) return;
      if (!r.ok) setErr(j?.error || `${r.status}`);
      else setRows(Array.isArray(j?.scans) ? j.scans : []);
    }, (e: unknown) => { if (live) setErr(String(e)); });
    return () => { live = false; };
  }, [id, token, apiFetch]);
  if (err) return <div className="px-3 py-3 text-[11px] text-red-400">{err}</div>;
  if (!rows) return <div className="px-3 py-3 text-[11px] text-zinc-500">loading scans…</div>;
  if (rows.length === 0) return <div className="px-3 py-3 text-[11px] text-zinc-500">not opened yet.</div>;
  return (
    <div className="px-3 pb-3 table-scroll">
      <table className="w-full text-[11px] data-table">
        <thead className="bg-zinc-950 text-zinc-500"><tr className="text-left"><th>time</th><th>what</th><th>device</th><th>city</th></tr></thead>
        <tbody className="divide-y divide-zinc-900">
          {rows.map((s) => (
            <tr key={s.id}>
              <td className="text-zinc-300 whitespace-nowrap tabular-nums">{when(s.scanned_at)}</td>
              <td className="text-zinc-400">{SCAN_ACTION_LABEL[s.action] ?? s.action}</td>
              <td className="text-zinc-400">{s.device}</td>
              <td className="text-zinc-400">{[s.city, s.country].filter(Boolean).join(', ') || '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length >= 200 && <div className="pt-2 text-[10px] text-zinc-500">the last 200 records.</div>}
    </div>
  );
}

function CreateForm({ token, apiFetch, onCreated }: { token: string; apiFetch: ApiFetch; onCreated: (row: CardLinkRow) => void }) {
  const [label, setLabel] = useState('');
  const [offer, setOffer] = useState('');
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [id, setId] = useState('');
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setErr('');
    if (!label.trim()) return setErr('give the card a label');
    if (!offer.trim()) return setErr('write the offer the page shows');
    if (id.trim() && !/^[a-km-np-z2-9]{6}$/.test(id.trim())) return setErr('a custom id is 6 characters from a-z and 2-9 without l, o, 0 or 1');
    setBusy(true);
    try {
      const r = await apiFetch('/internal/admin/card-links', token, {
        method: 'POST',
        body: JSON.stringify({
          label: label.trim(), offer: offer.trim(),
          subject: subject.trim() || `${label.trim()} × Platinum`,
          body: body.trim(),
          ...(id.trim() ? { id: id.trim() } : {}),
          ...(notes.trim() ? { notes: notes.trim() } : {}),
        }),
      });
      const j = await readJson(r);
      if (!r.ok) { setErr(j?.code === 'id_taken' ? 'that id is already a card link' : (j?.error || `${r.status}`)); return; }
      onCreated(j.card_link);
      setLabel(''); setOffer(''); setSubject(''); setBody(''); setId(''); setNotes('');
    } catch (e2) {
      setErr(String(e2));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="space-y-3 p-3 text-xs" aria-label="new card link">
      <p className="text-[11px] text-zinc-500">
        Label, offer, subject and body are readable by anyone who holds the link. Keep private context in notes.
      </p>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label><span className="label">label (who the card is for)</span>
          <input className="input w-full" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={80} placeholder="Acme" /></label>
        <label><span className="label">id (optional)</span>
          <input className="input w-full font-mono" value={id} onChange={(e) => setId(e.target.value.toLowerCase())} maxLength={6} placeholder="generated" /></label>
      </div>
      <label className="block"><span className="label">offer (the page's one line)</span>
        <input className="input w-full" value={offer} onChange={(e) => setOffer(e.target.value)} maxLength={200} placeholder="Try one of your workloads on Platinum." /></label>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label><span className="label">reply subject</span>
          <input className="input w-full" value={subject} onChange={(e) => setSubject(e.target.value)} maxLength={150} placeholder={`${label.trim() || 'Acme'} × Platinum`} /></label>
        <label><span className="label">reply body</span>
          <input className="input w-full" value={body} onChange={(e) => setBody(e.target.value)} maxLength={1000} placeholder="Let's try one of our workloads on Platinum." /></label>
      </div>
      <label className="block"><span className="label">notes (admin only)</span>
        <input className="input w-full" value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={2000} placeholder="met at the meetup, wants GPU" /></label>
      <InlineError msg={err} busy={busy} className="text-[11px] text-red-400" />
      <button type="submit" className="btn-primary" disabled={busy}>
        <Plus className="mr-1 inline-block h-3 w-3" strokeWidth={1.5} /><BusyLabel busy={busy} idle="create card link" working="creating…" />
      </button>
    </form>
  );
}

function Created({ row, origin }: { row: CardLinkRow; origin: string }) {
  const url = cardLinkUrl(row.id, origin);
  return (
    <div className="flex flex-wrap items-start gap-4 border-t border-zinc-800 p-3" aria-live="polite">
      <QrImage url={url} />
      <div className="min-w-0 space-y-2 text-xs">
        <div className="text-zinc-500">new card link for <span className="text-zinc-200">{row.label}</span></div>
        <div className="font-mono text-zinc-100 break-all">{url}</div>
        <div className="flex flex-wrap gap-2">
          <CopyBtn text={url} label="copy link" />
          <button type="button" className="btn-ghost" onClick={() => downloadQr(row.id, url)}>
            <Download className="h-3 w-3" strokeWidth={1.5} /><span>QR (.svg)</span>
          </button>
        </div>
      </div>
    </div>
  );
}

export default function CardLinksView({ token, apiFetch, uiConfirm }: Props) {
  const [rows, setRows] = useState<CardLinkRow[] | null>(null);
  const [err, setErr] = useState('');
  const [rev, setRev] = useState(0);
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState('');
  const [created, setCreated] = useState<CardLinkRow | null>(null);
  const [creating, setCreating] = useState(false);
  const [notice, setNotice] = useState('');
  const origin = typeof window === 'undefined' ? 'https://platinum.dev' : window.location.origin;
  const reload = useCallback(() => setRev((n) => n + 1), []);

  useEffect(() => {
    let live = true;
    void apiFetch('/internal/admin/card-links', token).then(async (r) => {
      const j = await readJson(r);
      if (!live) return;
      if (!r.ok) { setErr(j?.error || `${r.status}`); return; }
      setErr('');
      setRows(Array.isArray(j?.card_links) ? j.card_links : []);
    }, (e: unknown) => { if (live) setErr(String(e)); });
    return () => { live = false; };
  }, [apiFetch, token, rev]);

  useEffect(() => {
    window.addEventListener('pt:admin-refresh', reload);
    return () => window.removeEventListener('pt:admin-refresh', reload);
  }, [reload]);

  const missing = rows ? missingPrinted(rows) : [];

  const importPrinted = async () => {
    setBusy('import');
    try {
      const r = await apiFetch('/internal/admin/card-links/import', token, { method: 'POST', body: JSON.stringify(printedImport()) });
      const j = await readJson(r);
      setNotice(r.ok ? `imported ${j.imported?.length ?? 0} printed card(s); ${j.existing ?? 0} were already here.` : `import failed: ${j?.error || r.status}`);
    } finally { setBusy(''); reload(); }
  };

  const disable = async (row: CardLinkRow) => {
    const printed = isPrinted(row.id);
    if (!(await uiConfirm({
      title: 'Disable this card link?', subtitle: `${row.label} · /cm/${row.id}`,
      body: printed
        ? 'Its scans stop being recorded. This card is printed, so its page stays up with the printed text. There is no re-enable.'
        : 'Its page answers 404 and its scans stop being recorded. There is no re-enable.',
      confirmLabel: 'Disable', tone: 'danger',
    }))) return;
    setBusy(row.id);
    try {
      const r = await apiFetch(`/internal/admin/card-links/${encodeURIComponent(row.id)}/disable`, token, { method: 'POST' });
      if (!r.ok) setNotice(`disable failed: ${(await readJson(r))?.error || r.status}`);
    } finally { setBusy(''); reload(); }
  };

  return (
    <div className="min-w-0">
      <div className="flex flex-wrap items-center gap-3 border-b border-zinc-800 p-3">
        <div className="text-[11px] text-zinc-500">{rows ? `${rows.length} card link(s)` : ''}</div>
        {missing.length > 0 && (
          <button type="button" className="btn-secondary" disabled={busy === 'import'} onClick={() => void importPrinted()}>
            {busy === 'import' ? 'importing…' : `import ${missing.length} printed card(s)`}
          </button>
        )}
        <div className="ml-auto flex gap-2">
          <button type="button" className="btn-secondary" onClick={reload}><RefreshCw className="h-3 w-3" strokeWidth={1.5} /> refresh</button>
          <button type="button" className="btn-primary" onClick={() => setCreating((v) => !v)}>
            <Plus className="mr-1 inline-block h-3 w-3" strokeWidth={1.5} />new card link
          </button>
        </div>
      </div>
      {notice && <div role="status" className="border-b border-zinc-800 px-3 py-2 text-[11px] text-zinc-400">{notice}</div>}
      {creating && <CreateForm token={token} apiFetch={apiFetch} onCreated={(row) => { setCreated(row); setCreating(false); reload(); }} />}
      {created && <Created row={created} origin={origin} />}
      {err ? <div role="alert" className="p-4 text-xs text-red-400">{err}</div>
        : !rows ? <div role="status" className="p-4 text-xs text-zinc-500">loading card links…</div>
        : rows.length === 0 ? <div className="p-6 text-center text-xs text-zinc-500">no card links yet. import the printed cards or create one.</div>
        : (
          <div className="table-scroll">
            <table className="w-full text-xs data-table">
              <thead className="bg-zinc-950 text-zinc-500"><tr className="text-left">
                <th></th><th>id</th><th>label</th><th>url</th><th>scans</th><th>last scan</th><th>enabled</th><th className="pr-3 text-right">actions</th>
              </tr></thead>
              <tbody className="divide-y divide-zinc-900">
                {rows.map((row) => {
                  const url = cardLinkUrl(row.id, origin);
                  return [
                    <tr key={row.id}>
                      <td>
                        <button type="button" className="text-zinc-500 hover:text-zinc-200" aria-label={`scans for ${row.id}`} aria-expanded={open === row.id}
                          onClick={() => setOpen(open === row.id ? null : row.id)}>
                          <ChevronRight className={`h-3.5 w-3.5 transition-transform ${open === row.id ? 'rotate-90' : ''}`} strokeWidth={1.5} />
                        </button>
                      </td>
                      <td className="font-mono text-zinc-200">{row.id}{isPrinted(row.id) && <div className="font-sans text-[10px] text-zinc-500">printed</div>}</td>
                      <td className="text-zinc-300">{row.label}</td>
                      <td className="font-mono text-[11px] text-zinc-400"><a href={url} target="_blank" rel="noreferrer" className="hover:text-zinc-200">{url.replace(/^https:\/\//, '')}</a></td>
                      <td className="tabular-nums text-zinc-300">{row.scan_count}</td>
                      <td className="whitespace-nowrap text-zinc-400">{when(row.last_scan_at)}</td>
                      <td><span className={`badge ${row.enabled ? 'b-run' : 'b-mut'}`}>{row.enabled ? 'enabled' : 'disabled'}</span></td>
                      <td className="whitespace-nowrap pr-2 text-right">
                        <CopyBtn text={url} label={`copy link for ${row.id}`} />
                        <button type="button" className="btn-ghost" onClick={() => downloadQr(row.id, url)} aria-label={`QR for ${row.id}`}>
                          <Download className="h-3 w-3" strokeWidth={1.5} /><span>QR</span>
                        </button>
                        <button type="button" className="btn-ghost danger" disabled={!row.enabled || busy === row.id} onClick={() => void disable(row)}>
                          {busy === row.id ? 'disabling…' : 'disable'}
                        </button>
                      </td>
                    </tr>,
                    open === row.id ? (
                      <tr key={`${row.id}-scans`} className="bg-zinc-950/30">
                        <td></td>
                        <td colSpan={7} className="pb-1">
                          <div className="px-3 pt-2 text-[11px] text-zinc-500">
                            offer: <span className="text-zinc-300">{row.offer}</span>
                            {row.notes ? <> · note: {row.notes}</> : null}
                          </div>
                          <Scans id={row.id} token={token} apiFetch={apiFetch} />
                        </td>
                      </tr>
                    ) : null,
                  ];
                })}
              </tbody>
            </table>
          </div>
        )}
    </div>
  );
}
