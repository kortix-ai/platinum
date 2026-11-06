// bauth_invitation.status: the state set and its transitions, in one place.
//
//   pending ──accept──▶ accepted
//      │  ───decline─▶ rejected
//      └──cancel───▶ cancelled   (better-auth's own cancel writes 'canceled')
//
// Every state but `pending` is terminal. "Expired" is not a state: it is a
// pending row past expires_at, which no transition may leave from except a
// cancel (an operator tidying up). The /v1 DELETE hard-deletes the row instead.
//
// Writers go through moveInvitation, which moves the row only if it is still in
// an allowed from-state, so a read-then-write cannot overwrite a transition that
// landed in between (an accept racing a cancel, two accepts racing each other).
import { sql } from 'drizzle-orm';

export const INVITATION_STATES = ['pending', 'accepted', 'rejected', 'cancelled', 'canceled'] as const;
export type InvitationState = (typeof INVITATION_STATES)[number];

/** to-state -> the states it may be entered from. */
export const INVITATION_TRANSITIONS: Readonly<Record<'accepted' | 'rejected' | 'cancelled', readonly InvitationState[]>> = {
  accepted: ['pending'],
  rejected: ['pending'],
  cancelled: ['pending'],
};

/** Transitions that an expired invite may NOT take. Cancelling a dead invite is fine. */
const REQUIRES_UNEXPIRED: ReadonlySet<string> = new Set(['accepted', 'rejected']);

/**
 * Move invitation `id` to `to` if it is in an allowed from-state (and, for an
 * accept or decline, not expired). Returns true when this call moved it. Run it
 * on the transaction that does the rest of the work, so the move and its
 * consequences commit together.
 */
export async function moveInvitation(
  tx: { execute: (q: any) => Promise<any> },
  id: string,
  to: keyof typeof INVITATION_TRANSITIONS,
): Promise<boolean> {
  const from = INVITATION_TRANSITIONS[to];
  const rows = await tx.execute(sql`
    UPDATE bauth_invitation SET status = ${to}
     WHERE id = ${id}
       AND status = ANY(${'{' + from.join(',') + '}'}::text[])
       ${REQUIRES_UNEXPIRED.has(to) ? sql`AND expires_at > now()` : sql``}
     RETURNING id`) as any[];
  return rows.length > 0;
}
