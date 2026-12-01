"""Every customer email renders in the one Refined frame (PR #3889, 2026-12-01).

Before it, each template (verify, reset, invite, usage limit, balance) drew its own shell with the lockup inside
the card and an uppercase eyebrow over the heading, and the referral payout confirmation was bare <p> tags. Now
all 20 customer emails render through apps/api/src/email/templates/layout.ts: the lockup above the card, mono
headings, Inter sentences, one light CTA, the "Button not working?" link fallback and a Platinum line at the end.

The check reads what a recipient would get:
  - the live invite email, from GET /v1/auth/invite-email-preview, when the target serves it (the route is
    dev-only and answers 404 under PT_PRODUCTION=1, which is a skip of that half, not a failure);
  - every one of the 20 customer emails, rendered by this checkout's own templates with bun, the same functions
    the API calls when it sends them.
"""
from __future__ import annotations

import json
import os
import pathlib
import subprocess
import time

import checks_web_cm as web
import gutil as g
from core import Fail, Skip, check

_REL = pathlib.Path("apps") / "api" / "src" / "email" / "templates"


def templates_dir() -> pathlib.Path | None:
    """The checkout's email templates. The lane runs a copy of verify/giga that may sit outside a full checkout,
    so look beside it, under GIGA_REPO, and above the working directory; None when none of them has the frame."""
    roots = [web.REPO, *(pathlib.Path(os.environ[k]) for k in ("GIGA_REPO", "PT_REPO") if os.environ.get(k))]
    roots += [pathlib.Path.cwd(), *pathlib.Path.cwd().parents]
    for r in roots:
        if (r / _REL / "layout.ts").exists():
            return r / _REL
    return None

# Renders all 20 customer emails with the checkout's templates and prints their HTML as a JSON list.
RENDER = r"""
const T = process.argv[1];
const m = (f) => import(`${T}/${f}.ts`);
const { renderVerifyEmail } = await m('verify'), { renderResetPasswordEmail } = await m('reset');
const { renderInviteEmail } = await m('invite'), { renderUsageEmail } = await m('usageLimit');
const { renderBalanceEmail } = await m('balance'), { renderReferralPayoutEmail } = await m('referralPayout');
const to = 'giga@example.com', manageUrl = 'https://platinum.dev/dashboard?tab=billing';
const out = [
  renderVerifyEmail({ verifyUrl: 'https://platinum.dev/verify?token=t', recipientEmail: to, expiresInHours: 24 }),
  renderResetPasswordEmail({ resetUrl: 'https://platinum.dev/reset?token=t', recipientEmail: to, expiresInHours: 1 }),
  ...['admin', 'member'].map((role) => renderInviteEmail({ orgName: 'giga', inviterName: 'giga', role,
    acceptUrl: 'https://platinum.dev/dashboard?invite=inv_1', recipientEmail: to, expiresAt: new Date(Date.now() + 7 * 864e5) })),
  ...[{ kind: 'limit', pct: 50, spendUsd: 50, limitUsd: 100 }, { kind: 'limit', pct: 85, spendUsd: 85, limitUsd: 100 },
      { kind: 'limit', pct: 95, spendUsd: 95, limitUsd: 100 }, { kind: 'limit', pct: 100, spendUsd: 100, limitUsd: 100 },
      { kind: 'alert', spendUsd: 250, alertUsd: 200 }, { kind: 'stored', pct: 70, usedGiB: 70, limitGiB: 100 },
      { kind: 'stored', pct: 90, usedGiB: 90, limitGiB: 100 }].map((p) => renderUsageEmail({ ...p, manageUrl, recipientEmail: to })),
  ...[{ kind: 'balance_low', balanceUsd: 3.5, thresholdUsd: 5 },
      { kind: 'credits_exhausted', balanceUsd: -1.2, graceMinutes: 60, graceDeadlineIso: '2026-12-01T12:00:00.000Z' },
      { kind: 'credits_exhausted', balanceUsd: -0.4, graceMinutes: 60, graceDeadlineIso: null },
      { kind: 'promo_expiring', balanceUsd: 42, expiresIso: '2026-12-07T00:00:00.000Z' },
      ...['authentication', 'card', 'daily_cap', 'other'].map((cause) => ({ kind: 'topup_paused', balanceUsd: 4.1, cause,
        reason: 'declined', dailyCapUsd: 200, resumesAtIso: null }))].map((p) => renderBalanceEmail({ ...p, manageUrl, recipientEmail: to })),
  renderReferralPayoutEmail({ amount: '$30.00', method: 'paypal', methodLabel: 'PayPal', payoutEmail: to,
    requestId: 'rpo_giga', dashboardUrl: 'https://platinum.dev/dashboard#referrals', recipientEmail: to }),
];
console.log(JSON.stringify(out.map((x) => ({ subject: x.subject, html: x.html }))));
"""


def frame_problems(name: str, html: str) -> list[str]:
    """What keeps one rendered email from being in the Refined frame; empty when it is."""
    probs = []
    lockup, card = html.find(">PLATINUM</td>"), html.find("<!-- card -->")
    if lockup < 0 or card < 0 or lockup > card:
        probs.append(f"{name}: the lockup is not above the card")
    if "font-family:Inter," not in html:
        probs.append(f"{name}: no Inter body copy")
    if "Button not working? Paste this link into your browser:" not in html:
        probs.append(f"{name}: no 'Button not working?' link fallback")
    if 'Platinum &middot; <a href="https://platinum.dev"' not in html:
        probs.append(f"{name}: no Platinum line under the footer")
    head = html[html.find("<!-- body -->"):html.find("<h1")] if "<!-- body -->" in html else ""
    if "text-transform:uppercase" in head:
        probs.append(f"{name}: an uppercase eyebrow sits over the heading")
    if "<img" in html:
        probs.append(f"{name}: carries an <img>")
    return probs


def render_all(ctx, templates: pathlib.Path) -> list[dict]:
    t0 = time.perf_counter()
    p = subprocess.run([web._bun(), "-e", RENDER, str(templates)], capture_output=True, text=True, timeout=120)
    ctx.metric("email_render_ms", round((time.perf_counter() - t0) * 1000.0, 1))
    if p.returncode != 0:
        raise Fail(f"rendering the templates failed: {p.stderr.strip()[-400:]}")
    return json.loads(p.stdout.strip().splitlines()[-1])


@check("email.refined_frame", "email", kind="correctness", cost="light")
def email_refined_frame(ctx):
    """All 20 customer emails, as rendered by this checkout, are in the one Refined frame; so is the live
    invite email when the target serves its preview."""
    probs, live = [], False
    code, body = g.raw(ctx, "GET", "/v1/auth/invite-email-preview?org=giga&daysLeft=3", auth=False)
    ctx.calls.append(("GET", "/v1/auth/invite-email-preview", code))
    if code == 200:
        live = True
        probs += frame_problems("live invite preview", body.decode("utf-8", "replace"))
    else:
        ctx.note(f"the target answers {code} to the invite preview (dev-only, 404 under PT_PRODUCTION=1): "
                 "judged the checkout's renders only")

    templates = templates_dir()
    try:
        if templates is None:
            raise Skip(f"no apps/api email templates beside {web.REPO}")
        mails = render_all(ctx, templates)
    except Skip as e:
        if not live:
            raise Skip(f"no live invite preview ({code}) and {e}")
        ctx.note(f"rendered no checkout emails ({e}): judged the live invite preview only")
        mails = None
    if mails is not None:
        if len(mails) != 20:
            probs.append(f"rendered {len(mails)} emails, wanted 20")
        for m in mails:
            probs += frame_problems(m["subject"], m["html"])
        ctx.metric("emails_in_refined_frame", sum(1 for m in mails if not frame_problems(m["subject"], m["html"])))
    if probs:
        raise Fail("; ".join(probs[:6]) + (f" (+{len(probs) - 6} more)" if len(probs) > 6 else ""))
