// The claimed promo credit whose end date is still ahead, soonest first.
export type PromoRedemption = { id: string; amount_usd: number; expires_at: string | null; expired_at: string | null };

export function activePromoCredit(rows: PromoRedemption[] | undefined, now = Date.now()): PromoRedemption[] {
  return (rows ?? [])
    .filter((r) => r.expires_at && !r.expired_at && new Date(r.expires_at).getTime() > now)
    .sort((a, b) => new Date(a.expires_at as string).getTime() - new Date(b.expires_at as string).getTime());
}
