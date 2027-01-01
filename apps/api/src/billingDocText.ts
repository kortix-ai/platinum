// The words printed on a Platinum invoice, in one place.
//
// A credit purchase and an automatic top-up sell the same thing, so their
// invoices name it the same way: a customer's accountant files both under one
// line, and neither reads like an unexplained card charge. Nothing here may
// depend on anything but its arguments. The top-up invoice is created under an
// idempotency key, and Stripe rejects a replay whose parameters differ from the
// original, so these strings must be a pure function of the attempt.

/** What a payment buys. The line-item name on every payment invoice. */
export const CREDIT_LINE_NAME = 'Platinum compute credits';

/** The invoice memo: one sentence on what the credit pays for. */
export const CREDIT_MEMO =
  'Prepaid credit added to your organization\'s Platinum balance and drawn down by usage: sandboxes, browsers, storage and network.';

/** Line-item text for an automatic top-up. */
export const TOPUP_LINE = `${CREDIT_LINE_NAME} (auto top-up)`;

// Stripe's limits for an invoice custom field.
const FIELD_NAME_MAX = 40;
const FIELD_VALUE_MAX = 140;

/**
 * The custom fields printed under the invoice header. The organization id is the
 * one handle that ties a document to an account: a customer quotes it to support
 * and an operator finds the org by it. The org NAME is left off on purpose: it is
 * editable, and a rename between a top-up and its replay would change the
 * parameters of an idempotent create.
 */
export function orgCustomFields(orgId: string): { name: string; value: string }[] {
  return [{ name: 'Organization ID'.slice(0, FIELD_NAME_MAX), value: String(orgId).slice(0, FIELD_VALUE_MAX) }];
}

/** $55 → "$55", $54.5 → "$54.50", $1113.55 → "$1,113.55". */
export function fmtUsd(usd: number): string {
  const whole = Number.isInteger(usd);
  return '$' + usd.toLocaleString('en-US', {
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: 2,
  });
}

/**
 * Line-item text for a Checkout purchase. A pack names itself and the credit it
 * grants, which can exceed the price (a bonus pack); a custom amount is credited
 * 1:1, so the price already says it.
 */
export function purchaseLine(p: { packId: string; creditUsd: number } | { custom: true }): string {
  return 'custom' in p
    ? `${CREDIT_LINE_NAME} (custom amount)`
    : `${CREDIT_LINE_NAME} (${p.packId} pack, ${fmtUsd(p.creditUsd)} credit)`;
}
