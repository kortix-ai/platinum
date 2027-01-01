// POST /cm/<id>/choice — the click beacon from the card page (cm-client.tsx): which
// of "Book a call", "Email us" or "Start on your own" a person picked. Answers 204
// at once; after the response it posts one Slack line and, for a card the API
// knows, a scan record with the choice (lib/cm-scan.ts). Same coarse fields as the
// open: device family, Vercel's city and country. Never the IP, never the
// User-Agent string. The API caps records per card per minute, and the Slack line
// is sent only for a record it took (lib/cm-scan.ts recordAndPing).

import { after } from 'next/server';
import { API_ORIGIN, resolveCmLink } from '@/lib/cm-api';
import { CM_ID_RE } from '@/lib/cm-links';
import { CM_CHOICES, device, isChoice, isHuman, recordAndPing, scanRecord } from '@/lib/cm-scan';

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const choice = (await req.text().catch(() => '')).trim().slice(0, 16);
  const ua = req.headers.get('user-agent') || '';
  if (CM_ID_RE.test(id) && isChoice(choice) && isHuman(ua)) {
    const city = req.headers.get('x-vercel-ip-city');
    const country = req.headers.get('x-vercel-ip-country');
    after(async () => {
      const found = await resolveCmLink(id);
      if (!found) return;
      const rec = scanRecord(ua, city, country, choice);
      const place = [rec.city, rec.country].filter(Boolean).join(', ');
      const text = `${found.link.label} card: ${CM_CHOICES[choice]} · ${device(ua)}${place ? ` · ${place}` : ''}`;
      console.log(`[cm-choice] ${id} ${choice}`);
      await recordAndPing(id, rec, text, found.source, API_ORIGIN);
    });
  }
  return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
}
