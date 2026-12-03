---
icon: Gift
title: Referral program
description: Share your link, earn 10% of what the people you refer pay for 12 months, and take it out by PayPal, bank transfer or Platinum credits.
---

The referral program pays you for the people you bring to Platinum. Each person who signs up through your link earns you a share of what they pay. Your link, your numbers and your payouts are on the [Referrals page](https://platinum.dev/dashboard#referrals) of the dashboard.

Referrals are personal, so they live in the dashboard only. The API refuses an API key or an OAuth token here with `403 session_required`, and the SDKs and CLI have no referral commands.

## How it works

1. **Share your link.** Open the Referrals page from the account menu at the bottom of the dashboard sidebar. Your link has two forms that work the same way: `https://platinum.dev/r/<code>` and `https://platinum.dev/?r=<code>`.
2. **They sign up.** A person who opens your link and signs up within 90 days becomes your referral.
3. **They pay, you earn.** You earn 10% of what that account pays, for 12 months after it signs up.
4. **Get paid.** Each earning clears after 30 days. Then you request a payout of your available balance.

## The numbers

| Term | Value |
|---|---|
| Commission | 10% of what the referred account pays |
| Earning window | 12 months from the referred account's signup |
| Cap | $500 per referred account, net of refunds |
| Hold | 30 days from the payment, then the earning is available |
| Minimum payout | $25 |
| Link lifetime | 90 days from the first click |

These are the current values. A change applies to payments that arrive after it. An earning keeps the rate it was made at.

## What counts

- **New accounts only.** A person who already has an account never becomes a referral. A referral is fixed at signup and cannot move to another referrer later.
- **First link wins.** The first referral link a person opens is the one that counts. A later link does not replace it.
- **Real payments only.** Credit purchases and automatic top-ups count. Trial credit, promotion codes, granted credit and referral credit earn nothing.
- **The personal workspace.** Earnings come from the payments of the workspace the account gets at signup.
- **Refunds and chargebacks.** A refund or chargeback takes back the matching part of its earning. A failed refund or a won dispute gives it back.
- **No self-referral.** A referral to yourself earns nothing. It covers your own account and the same mailbox under another spelling. It also covers a payment with your own card or Stripe customer. A payment like that is held for review.

## Get paid

Request a payout on the Referrals page. A payout always takes your whole available balance, and you can have one open request at a time.

| Method | What happens |
|---|---|
| PayPal | You give your PayPal email. We send the money and mark the request paid. |
| Bank transfer | You give an email. We contact you there to arrange the transfer. |
| Platinum credits | The credit goes to an organization you belong to at once, as a "Referral credit" line in its billing activity. |

You get an email when you request a PayPal or bank payout. If we reject a request, its earnings return to your available balance and the page shows the reason.

## What you see

The Referrals page counts the people who opened your link in the last 30 days. It also counts who signed up and who pays. It shows what you earned, what is on hold, what is available and what was paid out.

The table of referred accounts shows a masked email, such as `a•••@g•••.com`, the join date, a status and the earnings. You never see the full address or what the account bought.

| Status | Meaning |
|---|---|
| signed up | The account exists and has not paid yet. |
| paying | The account paid at least once inside its window. |
| capped | The account reached the $500 cap. |
| window ended | The 12-month window is over. |

## Terms

- You are responsible for any tax on what you earn.
- Earnings from fraud, spam or self-referral are not paid. We can hold or reverse them.
- We can change or end the program. Earnings that are already available stay payable.
- Questions go to [hello@platinum.dev](mailto:hello@platinum.dev).
