// The one frame every Platinum email renders in ("Refined").
//
// Before this file each template carried its own copy of the shell, palette and
// lockup. They are now one function, so a change to the frame lands in every
// mail at once. Each template keeps its own copy and its own plain-text body;
// only the HTML around the copy lives here.
//
// The look follows apps/web/components/brand.tsx:
//   - the lockup (a solid square + PLATINUM, one colour) sits ABOVE the card;
//   - headings in mono, sentences in Inter (with a system fallback, since most
//     mail clients load no web fonts), one light CTA;
//   - hairline borders, sharp corners, near-black surfaces.
//
// Email-client rules this frame keeps (layout.test.ts pins them):
//   - fluid width: width:100% capped by max-width:520px, plus ONE Outlook ghost
//     table at width="520" (Word-engine Outlook ignores max-width);
//   - flat colours only, never a gradient under text: Gmail's mobile app inverts
//     solid colours and text but not background-image, so text on a gradient
//     loses its contrast when the app flips it;
//   - no <img>: images are blocked by default in many clients, and Gmail does
//     not invert them, so the logo is a background-coloured table cell that
//     inverts together with its text;
//   - a hidden preheader leads the body, so the inbox snippet is real copy.

export function esc(s: string): string {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Platinum palette (the dark scale in apps/web/components/brand.tsx).
export const C = {
  bg: '#0a0a0c',
  card: '#0e0e11',
  hair: '#1e1e22',
  line: '#26262c',
  text: '#e8e8ec',
  dim: '#a4a4ac',
  faint: '#8a8a91',
  quiet: '#5e5e64',
  paper: '#fafafb',
};
export const MONO = "'Obel Mono', 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";
export const SANS = "Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";

/** A value inside body copy, lifted to the primary text colour. */
export const strong = (html: string) => `<span style="color:${C.text};font-weight:500;">${html}</span>`;

/** A body paragraph in Inter. `html` is trusted markup: escape values first. */
export const para = (html: string, mb = 16) =>
  `<p style="font-family:${SANS};font-size:15px;line-height:1.6;color:${C.dim};margin:0 0 ${mb}px;">${html}</p>`;

/** A quieter supporting paragraph (reassurance, small print inside the card). */
export const note = (html: string, mb = 16) =>
  `<p style="font-family:${SANS};font-size:13px;line-height:1.6;color:${C.faint};margin:0 0 ${mb}px;">${html}</p>`;

function preheader(text: string): string {
  const spacer = '&#847;&zwnj;&nbsp;&#8203;'.repeat(30);
  return `<div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all;color:${C.bg};">${esc(text)}${spacer}</div>`;
}

/** Severity banner for usage and billing notices. Flat tint, one centred cell. */
export type Hero = { color: string; tint: string; glyph: string; figure: string; label: string };

export type EmailFrame = {
  subject: string;
  /** Inbox preview line. Say something the subject does not. Plain text. */
  preview: string;
  hero?: Hero;
  heading: string;
  /** Body markup, built with para()/note()/strong(); values already escaped. */
  body: string;
  cta: { label: string; url: string };
  /** Small print under the card. Trusted markup; values already escaped. */
  footer: string;
};

export function renderFrame(f: EmailFrame): string {
  const url = esc(f.cta.url);
  const hero = f.hero
    ? `
      <!-- hero banner: the severity tint carrying the badge, the big figure and
           the level. One centred cell, nothing else. -->
      <tr><td bgcolor="${f.hero.tint}" class="pt-hero" align="center" style="padding:36px 24px 32px;border-bottom:1px solid ${f.hero.color};background:${f.hero.tint};background-color:${f.hero.tint};">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:0 auto;"><tr>
          <td bgcolor="${f.hero.color}" width="64" height="64" align="center" valign="middle" style="background:${f.hero.color};background-color:${f.hero.color};width:64px;height:64px;border-radius:0;">
            <span style="font-family:${MONO};font-size:30px;line-height:64px;color:${f.hero.tint};font-weight:700;">${f.hero.glyph}</span>
          </td>
        </tr></table>
        <div class="pt-figure" style="font-family:${MONO};font-size:32px;font-weight:600;color:${f.hero.color};margin:16px 0 4px;">${esc(f.hero.figure)}</div>
        <div style="font-family:${MONO};font-size:10px;letter-spacing:0.2em;text-transform:uppercase;color:${C.dim};">${f.hero.label}</div>
      </td></tr>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="color-scheme" content="dark" />
<meta name="supported-color-schemes" content="dark" />
<title>${esc(f.subject)}</title>
<style>
  :root { color-scheme: dark; supported-color-schemes: dark; }
  @media only screen and (max-width: 480px) {
    .pt-shell { padding: 24px 12px !important; }
    .pt-pad { padding-left: 24px !important; padding-right: 24px !important; }
    .pt-hero { padding-left: 12px !important; padding-right: 12px !important; }
    .pt-title { font-size: 21px !important; }
    .pt-figure { font-size: 26px !important; }
    .pt-cta { width: 100% !important; }
    .pt-cta a { display: block !important; text-align: center !important; }
  }
</style>
</head>
<body style="margin:0;padding:0;background:${C.bg};">
${preheader(f.preview)}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${C.bg};">
  <tr><td align="center" class="pt-shell" style="padding:40px 16px;">
    <!--[if mso]><table role="presentation" width="520" cellpadding="0" cellspacing="0" border="0" align="center"><tr><td><![endif]-->
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:520px;margin:0 auto;">
      <!-- brand bar: the shared Platinum lockup, a 12px solid square and the
           wordmark in the SAME colour, as apps/web/components/brand.tsx draws it.
           Not an image (see the header comment). -->
      <tr><td style="padding:0 4px 24px;">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
          <td width="12" height="12" bgcolor="${C.text}" style="width:12px;height:12px;background:${C.text};background-color:${C.text};font-size:12px;line-height:12px;">&nbsp;</td>
          <td width="12" style="width:12px;font-size:12px;line-height:12px;">&nbsp;</td>
          <td valign="middle" style="font-family:${MONO};font-size:12px;font-weight:400;letter-spacing:0.22em;line-height:12px;color:${C.text};white-space:nowrap;">PLATINUM</td>
        </tr></table>
      </td></tr>
      <!-- card -->
      <tr><td style="background:${C.card};background-color:${C.card};border:1px solid ${C.hair};border-radius:0;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${hero}
      <!-- body -->
      <tr><td class="pt-pad" style="padding:${f.hero ? '36px' : '44px'} 40px 0;">
        <h1 class="pt-title" style="font-family:${MONO};font-size:24px;line-height:1.25;font-weight:500;letter-spacing:-0.01em;color:${C.paper};margin:0 0 12px;">${esc(f.heading)}</h1>
        ${f.body}
        <!-- CTA -->
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" class="pt-cta" style="margin:16px 0 0;">
          <tr><td bgcolor="${C.paper}" style="background:${C.paper};background-color:${C.paper};border-radius:0;">
            <a href="${url}" target="_blank" style="display:inline-block;padding:14px 24px;font-family:${MONO};font-size:12px;font-weight:600;letter-spacing:0.08em;text-transform:uppercase;color:${C.bg};text-decoration:none;">${esc(f.cta.label)}</a>
          </td></tr>
        </table>
      </td></tr>
      <tr><td class="pt-pad" style="padding:32px 40px 40px;">
        <p style="font-family:${SANS};font-size:13px;line-height:1.5;color:${C.faint};margin:0 0 6px;">Button not working? Paste this link into your browser:</p>
        <a href="${url}" target="_blank" style="font-family:${MONO};font-size:12px;line-height:1.6;color:${C.dim};word-break:break-all;">${url}</a>
      </td></tr>
        </table>
      </td></tr>
      <!-- footer -->
      <tr><td style="padding:24px 4px 0;">
        <p style="font-family:${SANS};font-size:12px;line-height:1.6;color:${C.faint};margin:0;">${f.footer}</p>
      </td></tr>
      <tr><td style="padding:24px 4px 0;font-family:${MONO};font-size:11px;letter-spacing:0.06em;color:${C.quiet};">
        Platinum &middot; <a href="https://platinum.dev" target="_blank" style="color:${C.quiet};text-decoration:none;">platinum.dev</a>
      </td></tr>
    </table>
    <!--[if mso]></td></tr></table><![endif]-->
  </td></tr>
</table>
</body>
</html>`;
}
