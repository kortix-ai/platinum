# Platinum web design system: rules for agents (and Figma → code)

How platinum.dev is styled, where every value lives, and how to turn a Figma frame (Figma MCP
`get_design_context`, which returns React + Tailwind) into code that belongs here. The rendered reference is
**`/design-system`** (`app/design-system/page.tsx`): every value and component below is live there.

Read `AGENTS.md` (this folder) for routes and the landing's history; this file is the styling contract.

---

## 1. Three style systems, one per surface. Pick by route first

| Surface | Routes | Root | Tokens | Primitives |
|---|---|---|---|---|
| **Site** (the brand) | `/`, `/design-system`, `/contact`, `/privacy`, `/terms`, `/cm/<id>`, `/blog`, `/changelog`, 404 | `<div className="landing-root">` | `--pt-*` in `app/_landing/landing.css` | `.pt-*` classes in `landing.css` (+ `app/cm/[id]/cm.css`, `app/contact/contact.css`) |
| **Product** | `/dashboard`, `/_admin`, `/tabs`, `/cli-auth` | none (global) | Tailwind `zinc-*`/`brand-*` remapped in `app/globals.css`; light = `.pt-light` | `.btn-*`, `.input`, `.frame`, `.badge`, `.seg-on` in `globals.css`; `components/*` |
| **Docs** | `/docs/**` | Fumadocs layout | `--color-fd-*` + `--pt-accent` in `app/docs/(guides)/docs.css` | Fumadocs UI |

A new marketing or brand page is a **Site** page. Every Site page except `/` and `/cm/<id>` wears the shared header
and footer: wrap it in `<SiteShell current="…">` from `app/_site/site-chrome.tsx` (links in `lib/site-nav.ts`, styles in
`app/_site/site.css`) and import `landing.css` before the page's own CSS so the page's rules win. Never import `landing.css` tokens into the dashboard or
dashboard utilities into the site: `landing.css` is scoped under `.landing-root` on purpose.

---

## 2. Tokens

### Site (`app/_landing/landing.css`)
CSS custom properties on `.landing-root`; the light theme is `[data-pt-theme='light'] .landing-root`, which
**inverts the scale and keeps each step's role** (pt-200 is primary text in both themes).

```css
.landing-root {
  --pt-50 … --pt-950;          /* tonal scale, see roles below */
  --pt-machined: #36363c;      /* border on hover */
  --pt-accent:   #a78bfa;      /* the ONE violet: code strings, focus marks (#6d4fd6 on paper) */
  --pt-hair: 1px solid var(--pt-800);
  --sh-fg / --sh-kw / --sh-str / --sh-dim / --sh-arg;   /* code tokens (highlight.ts rewrites Shiki to these) */
}
```

- **The file redefines `--pt-300/400/500` in later passes** ("READABILITY PASS", "CONTRAST/SIZE PASS 2"). The
  value that renders is the **last** top-level `.landing-root` block. Do not read the first block and copy a
  hex: `lib/brand-kit.ts` `parseLandingTokens()` computes the real cascade, and `/design-system` shows it.
- Roles (`lib/brand-kit.ts` `SCALE_ROLES`): 50 hover on brightest · 100 headlines, primary fill, active ·
  200 primary text · 300 body copy · 400 secondary text, quiet links · 500 labels, muted code, the dimmest text ·
  600 control borders and chevrons, never text · 700 underlines, list markers · 800 hairline borders · 850 row rules ·
  900 raised surface · 950 page background.
- Text contrast: every word needs 4.5:1 on `--pt-950`, units, labels and buttons included (WCAG 1.4.3 has no
  exception for short text). `--pt-500` is the dimmest tone that passes in both themes (8.0 dark, 8.4 light);
  `--pt-600` is 3.1 / 2.7 and `--pt-700` 1.8 / 1.7, so neither sets text. `test/brand-kit.test.ts` fails on a
  new landing rule or legal-shell style that sets text in either.
  `textContrast()` in `lib/brand-kit.ts` computes these from the CSS and `/design-system` prints them per value.
- Brand colours outside the scale: ink `#0a0a0a` and paper `#fafafb` (logo fills only); the violet field
  `#6e5ac4 → #352766 → #15102a` on `#0a0a0c` (`VIOLET_FIELD`, the landing pane's GrainGradient, brand art only);
  the metal gradient `.pt-metal` (type only).
- There is no token pipeline (no Style Dictionary, no Tailwind theme for the site). Tokens are hand-written CSS
  variables; the only transformation is `parseLandingTokens()` reading them back for the docs page.

### Product (`app/globals.css`)
Tailwind v4 `@theme` plus remaps: `--color-brand-*` is the platinum ramp (not purple); `.pt-light` /
`html.pt-boot-light` flip the full `zinc-*` and status ramps (red/amber/emerald/sky/…) for light mode, each
text step contrast-checked ≥ 4.5:1. Control height is one variable: `:root { --ctl-h: 36px; }`.

### Docs (`app/docs/(guides)/docs.css`)
Fumadocs `--color-fd-*` (HSL) for "showroom" (light) and "night shift" (dark), plus `--pt-accent` `#6d4fe0`.

---

## 3. Type

Two families, nothing else: Inter and Obel Mono. Both load in `app/layout.tsx` through `next/font/local` (no font is
fetched from Google at build). Obel Mono (typographic.systems/obel-mono, SIL OFL 1.1) comes from
`app/fonts/obel-mono.ts` (`--font-obel`, weights 300–600, one face per script stacked in the variable, built by
`scripts/build-obel-subsets.py`). Inter comes from `app/fonts/inter.ts` (`--font-inter`, 400–600, one face per script
generated from `app/fonts/inter/Inter.woff2` by `scripts/build-inter-subsets.py`). A Latin page downloads only the
Latin file of each. The docs read Inter from the root.
`test/self-hosted-fonts.test.ts` refuses a `next/font/google` import.

| Role (site) | How | Spec |
|---|---|---|
| Hero h1 | `.pt-hero-h1` | Mono 500, `clamp(28px, 3vw, 40px)` / 1.22, −0.015em |
| Section h2 | `text-[26px] sm:text-[34px] leading-[1.12]`, `letterSpacing: -0.015em` | Mono 400 |
| Body | default `.landing-root` text | Inter 400, 15px / 1.625, `--pt-300` |
| Small | card copy | Inter 13.5px / 1.55 |
| Label | `.pt-label` | Mono 500, 10px, 0.22em, uppercase, `--pt-500` |
| Code | `.pt-code` | Mono 13px / 1.75, never wraps, scrolls in its frame |
| Wordmark | `components/pt-logo.tsx` | Mono 400, 12px, 0.22em |

Rules: Inter for sentences; Mono for anything a machine could print (h1–h3, labels, tabs, buttons, numbers,
code). The mono list lives at the bottom of `landing.css`: give new numeric elements `tabular-nums` (which
also sets Mono) instead of a hand-set `font-family`. Headlines are sentences ending with a period. Uppercase
only for labels/tabs/buttons, tracked ≥ 0.12em. The signed-in dashboard sets interface text in Inter and keeps Mono for code, ids and keys
(`app/dashboard/shell.css`); the admin is Mono throughout (`html, body` in `globals.css`).

---

## 4. Components

No component library, no Storybook. `/design-system#components` is the living catalogue: each specimen is
drawn by the real class and shows the class name to copy.

**Site primitives (classes in `landing.css` and siblings):**

```tsx
<div className="pt-band"><span className="pt-label">Pricing</span></div>   {/* every section opens with this */}
<a className="pt-btn-primary" href="/dashboard#login">Get started</a>       {/* one per view */}
<a className="pt-btn-secondary" href="/docs">Read the docs</a>
<a className="pt-cta-quiet" href="/dashboard">Open the dashboard →</a>
<a className="pt-cm-act primary" href={booking}>                           {/* action cells: cm.css */}
  <span className="pt-cm-act-t">Book a 20-min call <span aria-hidden>→</span></span>
  <span className="pt-cm-act-s">Google Meet · 20 min</span>
</a>
<button className="pt-seg tabular-nums" data-on={on}>4<span className="pt-seg-unit">vCPU</span></button>
<input className="pt-range" type="range" />  {/* track = inline linear-gradient, see economics.tsx */}
<button className="pt-tab pt-frame-r" data-active={active}>README</button>
<input className="pt-ct-field" />            {/* contact.css */}
<div className="pt-frame"><InstallCode html={codeHtml} /></div>   {/* Shiki on the server, _landing/highlight.ts */}
<details className="pt-faq pt-frame-b"><summary className="pt-faq-q">…</summary></details>
```

**Product buttons (`components/ui/button.tsx`):** one rule for every page.

| Variant | Use it for |
| --- | --- |
| `accent` | The one main action of a surface: a page's create or connect button (`New sandbox`, `Add repositories`), an empty state's call to action, a dialog's or a card's confirm. One per surface. Creates carry `AddIcon`. |
| `secondary` | Every other action beside it: Cancel, Sync, Refresh, Download. |
| `ghost` | Quiet actions inside rows and toolbars, and icon-only buttons. |
| `danger`, `danger-ghost` | Destructive actions. A dialog that deletes confirms with `danger`, not `accent`. |
| `primary` | The sign-in screen only. Never in the dashboard. |

### Hit areas (accessibility)

Every click or touch target is at least 24 × 24 px (WCAG 2.5.8), and 44 px where there is room. A small control
keeps its look and gets a bigger target from the `hit-area` utility in `app/globals.css`: an invisible `::before`
that reaches past the box, so nothing moves.

```tsx
<button className="pt-theme-toggle hit-area-3">…</button>          {/* +12px on every side */}
<a href="/privacy" className="hit-area-y-3 hit-area-x-2">Privacy</a> {/* +12px above/below, +8px left/right */}
<a className="hit-area-[10px]">…</a>                                  {/* an exact length */}
```

- Sides: `hit-area-*` (all), `-x-*`, `-y-*`, `-t-*`, `-r-*`, `-b-*`, `-l-*`; they combine. `hit-area-debug`
  draws the area while you tune it.
- Keep neighbours apart: two areas that overlap send the click to the later element. In a row with a 22 px gap,
  the two sides together stay under 22 px.
- The utility owns the element's `::before` (and sets `position: relative`). Do not put it on an element that
  already draws a `::before`; wrap the content or move that decoration to `::after`.
- An `<input>` has no `::before`. `.pt-range` grows its own box to 64 px and takes the extra back with a negative
  `margin-block`, so the slider is easy to grab and the layout is unchanged. Do the same for any other input.
- Already applied: the theme toggle, the header logo (`components/brand-menu.tsx`), the header nav links and footer
  links on `/design-system`, `/contact` and `/cm/<id>`, and every `.pt-range` slider.

Site chrome: `app/_site/site-chrome.tsx` (`SiteShell`, `SiteHeader`, `SiteFooter`; the Products disclosure and the phone menu are the `site-nav.tsx` island). Focus on Site pages is the components/ui ring: `box-shadow: var(--pt-focus)` (1 px accent + 4 px accent at 15%), fields `var(--pt-focus-field)` with an accent border.

Shared React components: `components/brand.tsx` (the brand in one file: `BRAND_COLORS`, `BRAND_FONTS`, `PtMark`,
`PtWordmark`, `PtLockup`), `components/pt-logo.tsx` (the only wordmark, never re-type it),
`components/brand-menu.tsx` (header logo + right-click brand menu; use it in every site header),
`app/_landing/theme-toggle.tsx`, `app/_landing/install-code.tsx`, `app/_landing/feature-art.tsx` (isometric voxel
art: true cubes, Z = 14.8). Product: `components/platinum-select.tsx`, `date-picker.tsx`, `toast-host.tsx`,
`pane-tabs.tsx`, `expandable-table.tsx`, `spawn-sandbox-modal.tsx`, `components/tabs/*`.

Architecture: Next.js App Router. Pages are **server components**; interactivity lives in small `'use client'`
islands next to the page (`app/design-system/islands.tsx`, `app/contact/contact-form.tsx`). The dashboard and
admin are `@ts-nocheck` ports of old static pages: do not refactor them piecemeal.

---

## 5. Frameworks and build

Next.js 16.4 (App Router, Turbopack) · React 19.2 · TypeScript 5 (strict) · Tailwind CSS v4 via
`@tailwindcss/postcss` (no `tailwind.config.*`; theme in CSS) · bun (install, scripts, `bun test` with
`node:test` + happy-dom) · Fumadocs for docs · three.js, `@paper-design/shaders-react` and raw WebGL2 for the
3D scenes · Shiki for code · Phosphor icons (`@phosphor-icons/react`) everywhere.

This Next.js differs from older ones: read `node_modules/next/dist/docs/` before using an API. Checks before
a web change ships: `bun run typecheck`, `bun run lint`, `bun test test`, `bun run build`. CI builds the app and
uploads it prebuilt to Vercel (`.github/workflows/deploy-web.yml`): `main` on push, `staging` and `prod` from their
promotions. `bash infra/scripts/web-deploy-status.sh <main|staging|prod>` proves a lane's web deploy.

---

## 6. Assets

- Static files live in `apps/web/public/<feature>/` and are referenced by absolute path (`/brand/…`,
  `/cm/…`, `/team.png`). Pages use plain `<img>` with `{/* eslint-disable-next-line @next/next/no-img-element */}`;
  `next/image` appears once (`app/cm/[id]/page.tsx`). No `images` config, no custom CDN: Vercel serves
  `public/` from its edge.
- Brand files in `public/brand/` are **generated**, never hand-edited: `scripts/build-brand-assets.mjs` (logo
  SVG/PNG via sharp, the zip), `scripts/build-brand-wallpapers.mjs` (wallpapers from the landing shader) and
  `scripts/build-brand-3d.mjs` (the 3D renders in `public/brand/3d/`: each journey line and the launch tower,
  rendered through the landing's own scene code by `scripts/brand-3d/render.tsx`) and `scripts/build-brand-voxels.tsx`
  (run with bun: the voxel pieces as standalone SVGs in `public/brand/voxel/`, dark and light tones written in).
  Both rewrite `lib/brand-files.generated.ts`.
- Optimise by hand before committing: SVG for flat art, palette PNG for flat raster, JPEG (mozjpeg, 4:4:4)
  for photos and grain. Show a small preview on the page and link the full file.
- A page must never read `public/` with a dynamic `fs` path: Turbopack then traces all of `public/` into the
  server bundle. Use a literal path or a generated module.

---

## 7. Icons

- **Site:** inline SVG in the component, `stroke="currentColor"`, `strokeWidth` 1.3–1.6, `aria-hidden`, sized
  in px (11–18). Examples: the FAQ chevron (`_landing/faq.tsx`), the theme toggle's sun and moon. Arrows in
  text are the glyph `→` in `<span aria-hidden>`.
- **Product:** Phosphor (`@phosphor-icons/react`), the one icon set, regular weight unless a control needs `bold`
  (the create/add `+` is `components/add-icon.tsx`). Named imports, size in px:
  `import { Copy } from '@phosphor-icons/react'; <Copy size={14} aria-hidden />`. Server components import from
  `@phosphor-icons/react/dist/ssr`. Never add lucide-react or hand-drawn icon paths.
- No icon sprite, no icon font. Never use the retired terminal-prompt glyph as a logo; the square is the mark.

---

## 8. Styling approach

- **Plain global CSS with scoped prefixes**, not CSS Modules or CSS-in-JS. Site classes are `.pt-*` under
  `.landing-root`; a page adds its own file (`design-system.css`, `contact.css`) with a page prefix
  (`.pt-ds-*`, `.pt-ct-*`) and imports `landing.css` first. Tailwind utilities handle layout and one-off
  sizes; colours always come from `var(--pt-*)`, never a Tailwind colour class on the site.
- **Hard rules on the site:** `border-radius: 0` everywhere (forced by `.landing-root *`); 1px hairlines
  (`--pt-hair`) are the only border; one frame per artifact (no nested boxes, floating strips or overlapping
  cards); no shadows on the page; hover changes colour in 140–160 ms ease; content does not move on its own
  (the console showcase is one sanctioned exception; the sandbox scenes in `components/sandbox-motion` are the
  other, owner call 2026-12-05: a scene moves only to show a real state change, loops in the docs and on the
  newest blog post, plays on hover on a blog card, and never fades in on scroll); honour `prefers-reduced-motion` (the WebGL journey
  holds still and moves only with the scroll: `app/_landing/motion.ts`, pinned by `test/landing-motion.test.ts`).
- **Themes:** dark is the default. Light applies only when `localStorage['pt-theme'] === 'light'`, set pre-paint
  by the script in `app/layout.tsx` and toggled by `theme-toggle.tsx`. Never follow `prefers-color-scheme` on
  the site. Never hard-code a dark hex in a site component; the left journey pane is the one always-dark surface.
- **Responsive:** mobile-first Tailwind breakpoints (`sm` 640, `lg` 1024) in markup plus `max-width` media
  queries in `landing.css` (400, 639/640, 720, 1279). Page layouts switch to two columns at 1024. Test at
  390 px: `document.documentElement.scrollWidth` must equal the viewport (no horizontal scroll).

---

## 9. Project structure (`apps/web`)

```
app/
  layout.tsx            fonts, metadata, pre-paint theme script
  globals.css           product tokens + utilities (dashboard, admin)
  page.tsx              landing (server) + app/_landing/* (its CSS, components, 3D journey)
  design-system/        brand + design system page, islands.tsx, design-system.css
  contact/  cm/[id]/    site pages on landing.css
  blog/                 the blog (posts are blog/<slug>.md at the app root), blog.css, shell.tsx
  dashboard/  admin/    product SPAs (@ts-nocheck ports)
  docs/(guides)/        Fumadocs, docs.css
components/             shared React (pt-logo, brand-menu, selects, modals, tabs/)
lib/                    pure TS (brand-kit.ts, site.ts, api-proxy.ts, …), testable without React
public/                 static assets by feature; public/brand is generated
scripts/                build-time generators (docs sync, brand assets, wallpapers, 3D renders)
test/                   bun tests (*.test.ts|mjs)
```

Feature pattern: a route folder holds `page.tsx` (server), its CSS, and its client islands; shared logic goes
to `lib/` with a test in `test/`; a user-visible feature also gets a giga check in `verify/giga/` and an
evidence file (`evidence/README.md`).

---

## 10. Figma → code: the procedure

1. **Pick the surface** (section 1) from the target route. Site work starts from `.landing-root` + `landing.css`.
2. **Map colours to tokens, never paste hex.** Match each Figma fill to the role, not the nearest value:
   text → `--pt-200` (primary) / `--pt-300` (body) / `--pt-400` (secondary) / `--pt-500` (labels); borders →
   `--pt-hair`; hover border → `--pt-machined`; surfaces → `--pt-950` (page) / `--pt-900` (raised); fills of
   primary actions → `--pt-100`. A violet in the design is `--pt-accent` only if it is a code string or focus
   mark; anything larger is brand art (the field) or a mismatch to raise.
3. **Map type to roles** (section 3). Figma's font sizes rarely land on the scale: use the role's class or
   size, not the pixel value from the frame. Inter for sentences, Mono for the rest.
4. **Replace Tailwind output with project primitives.** `rounded-*` → delete (radius is 0); `shadow-*` →
   delete; `bg-zinc-900`, `text-gray-400` etc. → `var(--pt-*)`; buttons, segmented controls, tabs, fields →
   the `.pt-*` classes in section 4. Keep Tailwind for flex/grid, gaps and responsive prefixes.
5. **Logo and icons:** the logo is `<PtLogo />` (or `<BrandMenu />` in a header) or a file from
   `/brand/`; never an exported Figma vector. Icons follow section 7.
6. **Assets from Figma** go to `public/<feature>/`, optimised (section 6), referenced by absolute path.
7. **Verify** against `/design-system` and the checks in section 5, render at 1440 (dark and light) and 390,
   and confirm no horizontal scroll.
