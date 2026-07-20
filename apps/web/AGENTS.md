<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

# Platinum web — orientation for agents

Migration target for the old static `apps/web/` (index/dashboard/admin/docs HTML files). 1:1 feature parity is shipped; the landing has a fresh "platinum metallic" redesign.

## Stack
- Next.js 16 (App Router) · React 19 · Tailwind v4 · TypeScript · bun
- No shadcn yet — existing custom primitives carried over from `apps/web/`. Add shadcn only when redesigning dashboard/admin.

## Routes
| URL | File | Notes |
|-----|------|-------|
| `/` | `app/page.tsx` | Server component, new platinum-themed split landing |
| `/docs` | `app/docs/page.tsx` | Scalar API reference. Server-builds the live `/openapi.json` + repo `docs/*.md` guides into one document (`_docs/build-spec.ts`), themed platinum via `customCss` (`_docs/theme.ts`). Try-it rides the same-origin `/` proxy |
| `/dashboard` | `app/dashboard/page.tsx` | Full SPA, ~3400 LOC, **@ts-nocheck** — lifted verbatim from `apps/web/dashboard.html` |
| `/_admin` | rewritten to `/admin` → `app/admin/page.tsx` | **@ts-nocheck**, uses htm + xterm + lucide |

## API proxying
All `/api/*`, `/v1/*`, `/internal/*`, `/openapi.json`, `/docs/*.md` are rewritten in `next.config.ts` to `process.env.NEXT_PUBLIC_API_ORIGIN` (default `https://api.platinum.dev`). Cookie auth (`pt.session_token`, Domain=`.platinum.dev`) works because the frontend and the API share the apex. Browser sees same-origin.

## Landing design system (`app/_landing/`)
Scoped under the `.landing-root` class so it cannot leak into `globals.css` (which dashboard + admin still depend on).

- `landing.css` — CSS-var palette `--pt-50…950`, `.pt-metal` gradient text, `.pt-sheen` animation, `.pt-frame*` hairlines, `.pt-corners` + `.pt-tick-bl/br` for machined `+` corner marks, `.pt-btn-*`, `.pt-hero-h1`, `.pt-band` (section header rows: label + hairline only — the user removed the right-side metas, don't reintroduce them), `.pt-code` (install snippet, wraps like a terminal), `.pt-fgrid`/`.pt-fcard*` (feature specimen grid; cells are forced square by a zero-width `padding-bottom:100%` `::before` spacer + `grid-auto-rows:1fr` — NOT `aspect-ratio`, which Safari ignores on stretched grid items and the cells squash), `.pt-console*` (dashboard miniature) + `.pt-modal*`/`.pt-cursor` (the showcase's modal and driving cursor), `.pt-grain` (inline-SVG noise). Flat is the rule: one frame per artifact, no nested boxes, no floating strips, no overlap cards. No motion on the right pane artifacts (float/bob lives only in dashboard empty states) — sole sanctioned exception: the console showcase loop in `console-preview.tsx`, which the user explicitly requested; the voxel art stays static. The user also dislikes `+` corner ticks on terminal-like frames (removed from README install + console); economics still has them.
- `metallic-hex.tsx` — SVG hex with `feSpecularLighting` filter, animated point-light, axonometric offset for fake extrusion, gentle mouse-parallax tilt. **Placeholder for eventual WebGL** — swap in via `dynamic(import, { ssr: false })` when ready, don't add Three.js to the main bundle.
- `right-pane.tsx` + `scroll-spy-tabs.tsx` — the scrollable right column with `IntersectionObserver`-driven sticky tabs.
- `install-code.tsx` — tabbed CLI/SDK/MCP/Skill code block, code sits directly in the section frame. CLI tab shows a real session — commands must stay verbatim from `docs/cli.md`, no invented output.
- `feature-words.tsx` — the FEATURES section: a static hairline specimen grid (2 cols → 3 cols, 6 cells). Each cell = index + big voxel illustration + word + one terse line; the sixth cell is the Pt hallmark: the periodic tile stamped on an iso ingot (`HallmarkArt` in feature-art.tsx — same projection/tones, engraving laid on the top face via one plane matrix, never a flat bordered box). Pure CSS hover (piece brightens one tonal step, word goes metallic). No client state, no motion.
- `feature-art.tsx` — faithful JSX port of the dashboard's `eaVoxelSvg` empty-state voxel renderer, but with Z = 14.8 (√(13²+7²)) instead of the dashboard's 13/7/13: the vertical edge must equal the horizontal edge lengths or the cubes read squashed at landing sizes (user caught it — keep true cubes). The silhouette underlay is drawn FILLED + fat-stroked so the solid faces painted on top erase internal edges — only the outer contour survives; that filled underlay is what gives the pieces form (a stroke-only underlay reads as wireframe slop). Three solid face tints + a brighter `p`-flagged accent set, all `--vox-*` CSS vars in landing.css (never purple; hover swaps the whole set). Compositions: Isolate = block in corner ticks, Pause = two 3-tall slabs with a bar of air between, Fork = parent + two accent copies (connectors run center-to-center UNDER the solid cubes so only the gap segment shows), Migrate = dashed hull-outline ghost with internal Y edges → trajectory arrow → solid arrival, Scale = ascending columns with a lit crown. Static ground shadow under the solid mass only, normalized into a 160×112 frame.
- `use-cases.tsx` + `UseCaseArt` (in feature-art.tsx) — the USE CASES section ("What runs on Platinum.", between FEATURES and ACCESS): four horizontal specimen cards (voxel art left, title + terse line right). Only honest cases (coding agents, code execution, evals via snapshot-fork, live previews) — never claim computer-use/RL/etc. we don't ship. Art reuses the voxel system + top-face plane engraving (code bars, prompt glyph) and shares the .pt-fcard-art tone vars; the ucard svg must stay position:static (the square-cell absolute-svg rule would otherwise rip it out of flow).
- `console-preview.tsx` — the ACCESS section ("A sandbox in 400ms."): a SELF-DRIVING dashboard miniature. A cursor opens the New-sandbox modal, clicks Create, the row lands creating→running in 0.4 s, gets paused/resumed via row clicks, then deleted via the hover-revealed ✕ — full lifecycle on loop (~14 s), all state derived from one elapsed-time function, cursor waypoints measured off the live DOM. NO terminal/CLI strip in this artifact (user rejected it — the CLI lives in README's install tabs; the dashboard demos itself as a GUI). Timings are published p50s; ids fictional; prefers-reduced-motion gets a static populated frame.
- `economics.tsx` — the ECONOMICS section: two sliders drive live cost bars vs named competitors plus a "You keep $X/mo" figure (arithmetic vs the field's cheapest rate — never named). **Competitor names appear only inside this comparison table, nowhere else in copy.** Rates are verified published list prices — keep the comment block in sync when touching numbers.
- `cta-probe.tsx` — preserves the original sign-in detection that swaps the hero CTA on a live session.

Theme rules:
- Sharp edges only (`border-radius: 0` is forced inside `.landing-root`).
- Primary text colour is the platinum gradient (`.pt-metal`); use sparingly on headlines and inline keywords.
- Purple (`--pt-purple #a78bfa`) is for accents only — the "new" pill bullet, code `pt-kw`, the inner glow on the hex, and code tokens. Never for body text or chrome.
- Mono typography (JetBrains Mono). Wide tracking (`tracking-[0.16-0.22em]`) on uppercase labels.

## Dashboard + admin
Lifted verbatim from the static pages, including the `React.createElement(...)` and `htm` template styles. Both files start with `// @ts-nocheck` because they were untyped JS. **Don't try to convert to JSX or add types piecemeal** — that's the next phase, do it as one focused pass per page.

SSR caveats: any `useState(() => location.…)` / `useState(() => window.…)` initialiser must guard `typeof window === 'undefined'` (Next renders an initial pass on the server even for `'use client'` pages). The dashboard already has one such guard (top of `App()`); add more if you touch initialisers.

xterm: `apps/web/app/admin/page.tsx` re-publishes `window.Terminal` and `window.FitAddon.FitAddon` from the npm packages so the original `new window.Terminal(...)` references resolve. Don't remove the global re-publish unless you also refactor the terminal modal.

## What's left (in order)
1. Verify production build (`bun run build`) — not done yet because memory was tight; the typecheck passed.
2. Cutover deployment — swap `apps/web/vercel.json` to point at `apps/web/`, or set up `web` as its own Vercel project.
3. Redesign dashboard in the platinum theme (CSS re-skin first, JSX/TSX conversion second).
4. Redesign admin the same way.
5. Replace the SVG hex with a real WebGL piece, lazy-loaded.
6. Add shadcn primitives for the upcoming dashboard/admin redesigns.
