-- BILLING ORDER STATE CHECK (expand-only), the sibling of 0175. The set is
-- ORDER_STATES in billingOrders.ts, including the new 'held' (paid at Stripe,
-- not credited, waiting on an operator). NOT VALID: new writes are checked at
-- once, existing rows are not scanned, so an off-set historical row cannot fail
-- the deploy. VALIDATE later, by hand, once a query shows none exist.
ALTER TABLE "billing_orders" DROP CONSTRAINT IF EXISTS "billing_orders_state_ck";--> statement-breakpoint
ALTER TABLE "billing_orders" ADD CONSTRAINT "billing_orders_state_ck" CHECK ("billing_orders"."state" in ('quoted', 'paid', 'granted', 'refunded', 'disputed', 'canceled', 'expired', 'held')) NOT VALID;
