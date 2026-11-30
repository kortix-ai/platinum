# Platinum brand

Status: **draft for review** (2026-11-23). Nothing here is final until Marko signs off on section 1 to 3.

This file is the source for what Platinum says and how it looks. `DESIGN_SYSTEM.md` (same folder) stays the
styling contract for code: tokens, classes, routes. When the two disagree, fix `DESIGN_SYSTEM.md`.

The research behind every choice is in the launch brand audit (competitors, live-site audit, visual audit).

## Needs sign-off

| # | Decision | Proposed | Owner |
|---|---|---|---|
| 1 | Positioning sentence | Section 1 | Marko |
| 2 | Hero headline and subhead | Section 2 | Marko |
| 3 | Brand line | "Kill any machine. Lose nothing." | Marko |
| 4 | Five product one-liners | Section 3 | Marko |
| 5 | Is there a source for "3M+ sandboxes"? | Drop the number until there is | Marko |
| 6 | Do Runners and Inference launch publicly on day one? | Assumed yes | Marko, Kubet |
| 7 | New landing section order (section 11, step 4). The current order was approved earlier and is recorded in `AGENTS.md`. | Section 11 | Marko |

Not decided here: the license and when the repo goes public. Marko and Kubet own both. See section 9.

---

## 1. Positioning

**What Platinum is:** the open-source AI infrastructure cloud you can run yourself.

**Positioning sentence**

> For AI teams whose agents need real computers, Platinum is the AI infrastructure cloud where every machine is
> a versioned disk in object storage, so compute can be killed, forked or moved without losing work. It runs the
> same API on your hardware or ours, at published prices a third less than other sandbox clouds.

**The one idea:** storage is the product, compute is disposable. Every page, picture and demo should make this
idea easier to see. It is the thing competitors cannot copy by changing a price.

**Who it is for, in order**

1. AI product teams running agents at scale (coding agents, background agents, evals) whose sandbox bill is now
   a line item.
2. Platform teams that must run on their own hardware for compliance or cost.
3. Engineering teams with GitHub Actions spend. Runners need only a new `runs-on:` line.

**What we do not compete on:** "sandbox cloud". Ten vendors already claim it, and the line works with any of
their names in it.

## 2. Core messaging

| Element | Copy |
|---|---|
| Brand line | **Kill any machine. Lose nothing.** |
| Hero headline | **The AI cloud you can run yourself.** |
| Hero subhead | Sandboxes, volumes, CI runners, browsers and inference behind one API. Every machine is a versioned disk in object storage, so compute can die, fork or move without losing work. |
| Primary CTA | `Start building →` |
| Secondary CTA | `Self-host it →` |
| Platform section | One key for the whole agent stack. |
| Storage section | Storage that remembers. Compute that doesn't. |
| Pricing section | Same work. Lower bill. |
| Receipts section | Every number on this page has a receipt. |
| Brand art, 404, stickers | Element 78. Doesn't react. |

**Four pillars**

| Pillar | What it means | Proof to show |
|---|---|---|
| Kill any machine. Lose nothing. | Work lives in versioned storage, not on a host. | `npm install` on a volume 9.6 s, 12.6 s on local disk. Acknowledged `fsync` survived host loss, 3 of 3. |
| One cloud for the agent stack. | Computer, disk, CI, browser and model on one key and one bill. | Five products, one dashboard, one credit balance. |
| A lower bill, with the math shown. | Published rates and a calculator that links every competitor's rate. | vCPU-hour a third less than the two closest sandbox clouds (35.7%). CI minute 73% less than GitHub-hosted at 2 vCPU. |
| Yours to run, and to check. | The same API on your hardware. Every claim has a receipt, every limit is written down. | 245 evidence files, 79 `verify/` entries, a public limitations list. |

## 3. Products

The master brand is **Platinum**. Each product is "Platinum" plus a plain plural noun. No invented names.

```
PLATINUM   the AI cloud you can run yourself
   ├── Foundation   Platinum Volumes
   ├── Compute      Platinum Sandboxes · Platinum Runners · Platinum Browsers
   └── Models       Platinum Inference
```

| Product | One-liner | Number to show |
|---|---|---|
| **Platinum Sandboxes** | A microVM per agent that stops, resumes and forks without losing its place. | Running in 0.6 s (p50, production) |
| **Platinum Volumes** | Versioned disks that outlive every machine and roll back to any commit. | `npm install` 9.6 s vs 12.6 s on local disk |
| **Platinum Runners** | Change one `runs-on:` line. Pay about 70% less per CI minute. | $0.0008 per vCPU-minute |
| **Platinum Inference** | Open models over an OpenAI-compatible API, billed from the same credits. | 174 ms to first token |
| **Platinum Browsers** | Headless Chromium that stays signed in between runs. | 839 ms resume to ready |

Naming rules

- Always plural: "Platinum Sandboxes", never "Platinum Sandbox" as a product name.
- Write "Platinum" in full in copy. `pt` is the CLI only.
- In the dashboard and docs, the short form is the noun alone: Sandboxes, Volumes, Runners, Inference, Browsers.
- Order everywhere: Sandboxes, Volumes, Runners, Inference, Browsers.
- Apps and Workers stay out of launch navigation.

## 4. Voice

Platinum sounds like an engineer reading out a benchmark, with the sample size. It does not sound like a keynote.

| Scale | Where Platinum sits |
|---|---|
| Funny ↔ Serious | Serious. Dry wit only in brand art and the 404. |
| Formal ↔ Casual | Slightly casual. Contractions are fine. |
| Respectful ↔ Irreverent | Respectful to users and competitors. Irreverent only about hype. |
| Enthusiastic ↔ Matter-of-fact | Fully matter-of-fact. The number does the selling. No exclamation marks. |

**Rules**

1. Short sentences, one fact each.
2. Every number has a unit and a place: `0.6 s (p50, production)`.
3. Say where we are worse. The limitations list is part of the brand.
4. Competitor names appear only inside the pricing comparison table, with each rate linked to its source. Everywhere else, say "other sandbox clouds".
5. Say "a third less", not "a third cheaper" or "a third of the price".
6. Say "sandbox", never "box", "VM" or "environment".
7. Buttons say what happens: `Start building`, `Create sandbox`, `Add credit`.

**Use:** sandbox · volume · runner · browser · model · microVM · own kernel · versioned · commit · fork ·
roll back · stop / start · per second · p50 · measured · receipt · your hardware · run it yourself ·
published rate · one key, one bill · disposable compute

**Avoid:** innovative · seamless · cutting-edge · empower · unleash · revolutionize · next-gen · blazing ·
lightning-fast · world-class · enterprise-grade · effortless · magic · simply · just · easily · unlimited ·
infinite · game-changer · AI-powered

**Examples**

| Where | Write this | Not this |
|---|---|---|
| Headline | The AI cloud you can run yourself. | The next-generation AI cloud, built to unleash your agents. |
| Product | Platinum Volumes are versioned disks that outlive every machine. `npm install`: 9.6 s, against 12.6 s on local disk. | Blazing-fast, infinitely scalable storage that integrates seamlessly with your workflow. |
| Error | No capacity for 16 GB RAM in eu-west right now. Retry in a minute, or create in us-east. | Oops! Something went wrong. Please try again later. |
| Empty state | No volumes yet. Create one: `pt volume create work` | Looks like there's nothing here! |
| Email subject | Your runners cost $41.20 this week | You're saving BIG with Platinum Runners! |
| Social | Kill a host mid-`npm install`. Start the sandbox elsewhere. The install is still there. | We're revolutionizing AI infrastructure! |
| Support | You're right: stop dropped the memory because that sandbox has a volume-backed root disk. Detach it before stop and memory is kept. | So sorry for any inconvenience! Our team is working hard on it. |

## 5. Numbers we can use

Use only these in marketing copy. Each one links to its receipt on the page.

| Number | Meaning | Source |
|---|---|---|
| 0.6 s | create to running, production p50 (0.629 s, n=42) | `evidence/2634` |
| under 300 ms | start a stopped sandbox, p50 (287 ms, n=10) | `evidence/3193` |
| 9.6 s vs 12.6 s | `npm install` on a volume vs local ext4 | `docs/internal/north-star.md` |
| 3 of 3 | acknowledged `fsync` blocks restored after host loss | `evidence/2725` |
| a third less | vCPU 35.7% and RAM 33.3% under the two closest list rates (named in the pricing table only) | `app/_landing/economics.tsx` |
| 73% less | per CI minute at 2 vCPU vs GitHub-hosted | `apps/api/src/runners/labels.ts` |
| 174 ms | time to first token through Platinum Inference (Development) | `evidence/2590` |
| 839 ms | browser resume to CDP-ready | `evidence/3241` |
| 245 | evidence files in the repo | `ls evidence/*.json` |

**Retire from the site**

| Claim | Why | Replace with |
|---|---|---|
| "Boot in 400 ms" | Production measures 0.629 s. 396 ms is one phase only. | "Running in 0.6 s (p50, production)" |
| "20k+ stars" badge | It links to `kortix-ai/suna`, a different repo. | "Built by the Kortix team (20k+ stars on Kortix)" |
| "3+ million sandboxes" | No source in the repo. | Drop until there is a query and a date. |

## 6. Visual identity: Machined Platinum

Platinum is a dense, machined metal. The identity is one repeated square, measured gaps and cut edges.

### 6.1 The hard rules

1. **Corner radius is zero. Everywhere.** Buttons, inputs, cards, tags, avatars, modals, code blocks, images,
   sliders, status marks, loaders and focus rings. No exceptions.
2. **The mark is a solid square.** Never a dot, a circle, a rounded tile or a square with a hole.
3. **One accent: violet.** Products do not get their own colours.
4. **One illustration style: the isometric cubes.** No other icon or illustration style on brand surfaces.
5. **One frame per object.** A 1 px hairline, no shadows, no glows, no gradients on the mark or on text you can click.

### 6.2 Mark and lockups

- Master lockup: the square, then `PLATINUM` in JetBrains Mono 400, uppercase, tracked +0.22em.
- One unit `u` is the square's side and the wordmark's font size. Gap from square to P: `1u`. Clear space on all
  sides: `1u`.
- Minimum size: 100 px wide (`u` = 12 px). Below that, use the 16 px square alone.
- Product lockup: the master, a `1u` gap, then the product name in Inter 500 at `1.17u`, no tracking.
  Example: `■ PLATINUM  Sandboxes`.
- The mark is ink `#0a0a0a` or paper `#fafafb` only, on a solid ground.

### 6.3 Colour

| Role | Dark | Light | Contrast on page (dark / light) |
|---|---|---|---|
| Page | `#0a0a0c` | `#fafafb` | |
| Raised surface | `#0e0e11` | `#f4f4f6` | |
| Hairline (decorative) | `#1e1e22` | `#e3e3e7` | |
| Control border | `#777780` | `#767680` | 4.5 / 4.3 |
| Headings, primary button fill | `#f4f4f7` | `#131316` | 18.0 / 17.8 |
| Body text | `#d6d6db` | `#26262c` | 13.7 / 14.4 |
| Muted text | `#a4a4ac` | `#4a4a53` | 8.0 / 8.4 |
| Accent (violet) | `#a78bfa` | `#6d4fd6` | 7.3 / 5.4 |
| Success | `#84d6b0` | `#176846` | |
| Warning | `#f1bd76` | `#865200` | |
| Danger | `#ff9e9e` | `#992f42` | |
| Info | `#8fc6ef` | `#24628a` | |

- Violet marks three things only: keyboard focus, the selected item and strings in code. It never appears in
  the cube art.
- Primary buttons are inverted platinum: heading colour as fill, page colour as text. Never violet.
- Status colours are for state and charts. Always pair them with a word or a shape.
- All text meets 4.5:1. The hairline is decoration; a control that must be seen uses the control border.
- Dark is the default. Light is a full remap, not an inversion of images.

### 6.4 Type

| Role | Face | Size / line | Notes |
|---|---|---|---|
| Hero h1 | JetBrains Mono 500 | 32 to 48 px / 1.14 | tracking −0.025em |
| Section h2 | JetBrains Mono 500 | 26 to 34 px / 1.18 | tracking −0.015em |
| h3 | JetBrains Mono 500 | 22 / 28 px | |
| Component title | Inter 600 | 18 / 24 px | |
| Prose | Inter 400 | 16 / 26 px | 60 to 72 characters per line |
| UI text | Inter 400 or 500 | 14 / 21 px | |
| Buttons, code, numbers | JetBrains Mono | 13 / 20 px | tabular numerals |
| Labels | JetBrains Mono 500 | 12 / 16 px | uppercase, +0.06em |

Mono is for headings, code, labels, controls and numbers. Inter is for sentences and product names.
Sentence case everywhere. Uppercase only for short labels and the wordmark.

### 6.5 Space, layout and components

- Spacing steps: 4, 8, 12, 16, 24, 32, 48, 64, 96 px.
- Columns: 4 under 640 px, 8 from 640 px, 12 from 1024 px. Content is at most 1280 px wide.
- Buttons and inputs: 40 px tall, 44 px touch target. Three button kinds: filled (primary), outlined
  (secondary), underlined text.
- Focus: the accent ring. A bordered control turns its border violet and gets a 3 px violet halo at 15%
  (`focus:border-ring focus:ring-3 focus:ring-ring/15 focus:outline-none`). A borderless control gets a 1 px
  violet line plus the halo. Fields show it on any focus, other controls on keyboard focus only.
- Status: a small square plus a word. Never a round dot.
- Loading: three square cells, one brighter in turn. Never a spinning ring.
- Avatars: square crop or square initials tile.
- Tables: 40 px rows, 1 px row rules, numbers right-aligned in mono.

### 6.6 Motion

- 120 ms for hover and press, 160 ms for selection, 220 ms to enter, 140 ms to exit.
- Easing `cubic-bezier(.2,.7,.2,1)`. Opacity and at most 4 px of movement.
- Motion explains one thing at a time. With reduced motion on, show the end state.

## 7. Illustration: the isometric cubes

The cubes on the landing page ("What runs on Platinum", the feature art) are the brand's illustration style.
We keep this style and grow it. Nothing else joins it.

### 7.1 Drawing rules

1. **One cube, one size.** Every drawing is built from the same cube on the same isometric grid
   (`app/_landing/feature-art.tsx`: width 13, projected half-height 7, vertical edge 14.8). Never scale a
   single cube inside a drawing; add more cubes instead.
2. **One light.** Top face lightest, right face mid, left face darkest. The same in every drawing.
3. **Two materials, both platinum.** Standard and the brighter accent material (the `--vox-*` tones). The
   accent marks the part being explained, or separates two kinds of thing (a volume and the compute on it).
4. **Never purple.** The cubes are metal. Violet stays in the interface.
5. **Square edges.** No rounded cubes, no soft shadows. The only shadow is the flat ground shadow already in the art.
6. **No text inside the drawing.** The caption sits under it.
7. **It must read in grey.** If the drawing only works with colour, redraw it.

### 7.2 The five product icons

| Product | Drawing | What it shows |
|---|---|---|
| Sandboxes | One cube inside four detached corner guides | Isolated compute |
| Volumes | Three flat plates on a shared base, the top plate forking in two | Versions that share a base |
| Runners | Three cubes on a rail, the middle one active | A job moving through stages |
| Inference | Lines of small cubes merging into one cube, one line leaving | Requests through a model |
| Browsers | Two offset window frames made of cubes, one in front | A browser session |

### 7.3 The signature picture

One drawing carries the whole brand: a storage block at the bottom stays still while the cubes above it start,
fork, pause and get replaced. One host is struck out; its sandbox appears on the next host with the same
volume. Use it in the storage section of the landing page, the launch post and the master share image.

### 7.4 Three sizes

| Size | Use | Detail |
|---|---|---|
| Scene | Landing sections, share images, launch post | Full drawing, ground shadow |
| Icon (48 to 96 px) | Product cards, use-case cards, docs page headers, empty states | The product drawing |
| Glyph (16 to 24 px) | Navigation, dashboard sidebar, tabs | Simplified: 1 to 3 cubes, no shadow |

### 7.5 Where they appear

Products menu · product cards and product pages · use-case cards · dashboard sidebar and empty states ·
docs section headers · share images · 404 page · wallpapers and stickers.

### 7.6 Motion on icons

The cube art is static. On hover the whole piece brightens one tonal step, as it does today. Nothing moves.

## 8. Share images

- Six covers, 1200 × 630: the master and one per product. Each has the lockup, the one-liner and the product
  drawing, with a 64 px safe margin.
- Check every cover at 300 px wide before shipping. The mark must still be a clear square.
- Docs and blog cards use the same layout. Replace the current docs card (a glowing violet circle) and
  `/aec-cover.png` (a rounded mark and the old headline).

## 9. Open source, self-hosting and the repo

Marko and Kubet own the license and the date the repo goes public. Copy follows whatever is true on the day.

- Copy may call Platinum an open-source project.
- Until the repo is public: the `Self-host it` CTA goes to the self-hosting docs or to "Talk to us". Do not show
  a GitHub link, a stars count, or an install command that pulls from the private repo.
- When the repo is public: add the GitHub link to the nav and footer, show the real star count, and show the
  one-line installer in the hero tabs.
- Keep the FAQ answer to "Is it open source?" in one place so it changes in one edit.
- Self-hosting gets one answer on every surface: the FAQ, the compare pages, the docs and the README.
- Inference: say "an OpenAI-compatible inference API on your Platinum bill". Do not say "our GPUs" or "our
  models" until models run on Platinum hardware.

## 10. Do and don't

| Do | Don't |
|---|---|
| Show the square and wordmark together on first sight | Swap the mark for a dot, a prompt or a rounded tile |
| Name each product and draw what it does | Give a product its own colour, typeface or logo |
| Put a unit, a percentile and a place on every number | Write "fast", "instant" or "sub-second" with no definition |
| Pair every status colour with a word | Rely on red and green alone |
| Use the isometric cubes for every picture | Add stock icons, 3D renders in another style, or emoji |
| Keep the cubes platinum and still | Colour a cube violet or animate the art |
| Keep grain and metal finish for large art | Put a gradient, glow or shadow on the mark or on buttons |

## 11. Rollout order

1. Sign off sections 1 to 3.
2. Square corners and shared tokens across site, docs and dashboard, with a test that fails on any radius.
3. Draw the five product icons and the signature picture.
4. Landing page: new hero, product row, storage section, pricing page, footer.
5. Copy pass: retire the three claims in section 5, "box" to "sandbox", one self-host answer.
6. Share images.
7. Dashboard: sidebar order, product glyphs, empty states, square status marks and loaders.
