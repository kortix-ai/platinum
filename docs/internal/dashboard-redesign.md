# Dashboard redesign

Status: in progress, uncommitted on `feat/web/dashboard-redesign` (2026-11-24). Owner: Jay.

Done so far: phase 0 (brand decided by Jay: monochrome, Inter for interface text, mono for code and ids,
accent only as the focus ring); phase 3 shell (`app/dashboard/shell.tsx`, `shell.css`: icon rail, top bar,
account menu, ⌘K); phase 2 tokens for the dashboard scope; Sandboxes toolbar, headers and empty state.

The Platinum dashboard (`/dashboard`: sandboxes, templates, volumes, inference, keys, secrets, webhooks,
organization, members, billing, account) moves to the reference app's UI and interaction patterns. Every UI change to the
dashboard copies the matching reference screen from Mobbin first. This file is the plan and the reference index.

## 1. Outcome

**Product outcome:** a developer reaches "first sandbox running" and finds any resource without hunting.

| HEART signal | Metric | Baseline | Target |
| --- | --- | --- | --- |
| Task success | Sign-up to first sandbox created, same session | measure before P1 | +20% |
| Task success | Median clicks to open one sandbox's terminal from `/dashboard` | measure before P2 | 2 or fewer |
| Happiness | Council UI score per PR | n/a | 9/10 or higher |

Measure the baselines on dev before the first PR. The feature evidence rules in `AGENTS.md` apply.

## 2. the reference app's design language

Read from the 60 Mobbin screens indexed in section 7. Copy these rules, then map them onto Platinum tokens.

| Area | Reference rule |
| --- | --- |
| Colour | Monochrome. Black primary button in light mode, white in dark. No brand accent. Colour only for data and status (category dots, green income, red delete). |
| Surfaces | Flat page, 1px hairline borders, square corners (0 to 2px radius). No shadows except on floating layers. |
| Type | Small sans for UI (12 to 14px). A serif display face for greetings and big KPI words ("Good morning, Sam", "No Active Client"). Numbers large and plain (`$468`). |
| Density | Table rows about 36px. Generous page margin. Settings content in one 460px column, left aligned. |
| Shell | 70px icon rail. It expands on hover to about 240px with labels and nested items (Invoices → Products, Create new). Top bar: `Find anything…` search (⌘K), bell, avatar. |
| Header actions | Page toolbar on one row: search field with filter icon on the left; column toggle, `+`, and an `All / Review (n)` segmented control on the right. |
| Tables | Full-width bordered grid, checkbox column, sortable headers, horizontal scroll arrows on the first column header, `Actions` column with `⋯` menu. Column visibility menu with checkboxes. Bulk bar slides up from the bottom: `2 selected · Deselect · Export ▾`. |
| Sheet | Right sheet about 40% wide for detail and create/edit. Header (account, date), big value, two-column fields, collapsible sections (Attachments, General, Note), footer with keyboard hints (`⌘M Mark ready`, ↑ ↓ to move rows, `Esc`). Full-width black submit at the bottom. |
| Dialog | Small centred card, title + close `×`, one-line description, fields, full-width or right-aligned black primary. |
| Confirm | "Are you absolutely sure?" + consequence sentence. Type `DELETE` to confirm for destructive actions. Optional amber box listing what goes. `Cancel` (outline) + `Confirm` (black). |
| Settings card | Title, description, control, then a footer strip with a hint on the left and `Save` on the right. Danger card has a red border and red `Delete`. |
| Settings nav | Text tabs across the top: General · Billing · Members · Notifications · Developer. Sub-tabs inside a tab (Team Members · Pending Invitations). |
| Menus | Plain list, 13px, hairline separators between groups, right-aligned checkmark for the selection, destructive item red, submenus with `›`. |
| Popover filter | Grouped sections with small caps headings (PERIOD, REVENUE TYPE, CURRENCY), checkmark selection, two-month range calendar beside it. |
| Empty state | Centred title + one or two lines + one outline or black button. No illustration. |
| Toast | Bottom-left, flat card, check icon + short sentence ("Transaction updated"). |
| Notifications | Bell popover: Inbox / Archive tabs, settings cog, rows with icon, sentence, relative time, archive icon, `Archive all` footer. |
| Command menu | Wide centred palette: `Type a command or search…`, grouped results (Vault, Customers), row actions on hover, ↑ ↓ ↵ hints in the footer. |
| API keys | Developer tab: table (Name, User, Permissions, Created, Last used, `⋯`). Create dialog with All / Read only / Restricted segmented control and a None/Read/Write radio grid per resource. "Shown only once" dialog with copy field and `Done`. |

## 3. What not to copy

- **Not the reference app's brand.** Do not use their logo, name, serif font files or copy. We copy layout, density and
  interaction, not identity.
- **Not their code.** the reference app's repository is AGPL-3.0. Copying its source into Platinum puts Platinum under AGPL.
  Re-implement every component from the screenshots.
- **Decide one brand conflict first (blocking, Marko).** Today the dashboard is monospace (JetBrains Mono)
  with a violet accent (`--ui-accent: #a78bfa`). the reference app is sans and monochrome. Proposal: sans for UI text,
  mono only for ids, code and numbers in tables; the accent survives only as the focus ring. `BRAND.md` is
  still a draft, so record the decision there.

## 4. Component inventory

`components/ui/` already has Radix-based primitives (dialog, alert dialog, popover, tabs, tooltip, menu, select,
combobox, toast). The work is mostly restyling them and adding four missing pieces.

| Component | Reference | Platinum today | Work |
| --- | --- | --- | --- |
| App shell: rail + top bar | [sidebar expanded](https://mobbin.com/screens/647eb31b-b5b8-4af5-bc99-0dab7dfc5d03), [collapsed rail](https://mobbin.com/screens/81c7d1a0-4f1f-4907-87f0-d56326e0d892) | fixed 300px sidebar with workspace switcher in `page.tsx` | new `AppShell`: hover-expand rail, top bar |
| Command menu | [⌘K palette](https://mobbin.com/screens/72463f97-e723-4e03-be40-1cbb93df4d50) | none | **new** `CommandMenu` (Radix Dialog + list, no new dependency) |
| User menu | [avatar menu](https://mobbin.com/screens/e506f9c0-617b-4bc4-9029-0dd4cca67b43) | account footer in sidebar | move to top-bar avatar: name, email, Account, Support, Teams, Theme submenu, Sign out |
| Notifications | [bell popover](https://mobbin.com/screens/2ccaa357-1ff9-45de-82d2-84ac36fff008) | none | **new**, phase 9; source is the audit log |
| Data table | [table](https://mobbin.com/screens/81c7d1a0-4f1f-4907-87f0-d56326e0d892), [column menu](https://mobbin.com/screens/5963f792-d53e-4b62-9886-1fcaabac8c8d), [row menu](https://mobbin.com/screens/0bc9f455-042a-4022-b5ee-29aa941192ca), [bulk bar](https://mobbin.com/screens/125ff13b-e4f6-4a43-9254-de837b207235) | `SortTh` tables, per-row icon buttons, repeated in each tab | one **new** `DataTable`: columns menu, `⋯` row menu, bulk bar, sticky header |
| Sheet | [detail](https://mobbin.com/screens/4d07acff-0b2d-495e-8e1d-efb4f3f91703), [create](https://mobbin.com/screens/2f2841cc-8b0e-4e19-9519-6b5a382c50aa), [edit](https://mobbin.com/screens/638c6601-1724-4aec-8ac6-a9fe5e938d14) | sandbox detail view, `spawn-sandbox-modal.tsx` | **new** `Sheet` on Radix Dialog; sandbox detail and "New sandbox" move into it |
| Dialog | [edit](https://mobbin.com/screens/c8e21589-7815-4362-866b-8f3e6e6c8bae), [invite](https://mobbin.com/screens/b047c098-2b2c-4c70-8143-3742c9367a30), [share](https://mobbin.com/screens/fada3277-3426-42dc-a334-24536bee8194) | `overlay.tsx` Dialog | restyle |
| Confirm | [type DELETE](https://mobbin.com/screens/f69def95-802f-42a9-9981-146b995c16ba), [with list](https://mobbin.com/screens/93406cb1-9332-4bb5-b059-5983c7bd237a), [simple](https://mobbin.com/screens/faad1dc1-887d-48f1-9562-e676a959715d), [inline](https://mobbin.com/screens/d6c9d842-f05c-4b34-8781-c4e7f1c9666f) | `overlay.tsx` AlertDialog | restyle + `confirmText` prop |
| Dropdown / sort menu | [sort](https://mobbin.com/screens/5a8f6c30-e049-4951-88de-0583245d8eb6), [submenus](https://mobbin.com/screens/7ccad605-1d70-48c4-b6f7-db9251b07ae1) | `menu.tsx` | restyle |
| Filter + date range | [period popover](https://mobbin.com/screens/98265178-0905-4cd9-b917-2437c86712cc), [range calendar](https://mobbin.com/screens/d577de56-8df0-4645-b6c0-e02c089f59dd) | `date-picker.tsx` | restyle; grouped popover |
| Settings card | [general](https://mobbin.com/screens/ae6e20d3-b687-4cd6-879b-f35eb7b015d3), [danger](https://mobbin.com/screens/d01b9e2d-1b42-43b6-a520-64ceb430442c), [toggles](https://mobbin.com/screens/1083c895-f73e-4123-a931-2d0e1d6ec7e7) | ad hoc per tab | **new** `SettingsCard` (title, description, body, footer hint, action, `danger`) |
| Settings tabs | [org tabs](https://mobbin.com/screens/ae6e20d3-b687-4cd6-879b-f35eb7b015d3), [account tabs](https://mobbin.com/screens/aa4457d6-9eba-4d07-9fcc-ef5ee0f9116e) | separate sidebar items | merge into Settings with text tabs |
| Members | [list](https://mobbin.com/screens/e7d77ab8-e09a-4583-b1d3-27aa2be386e4), [pending](https://mobbin.com/screens/709ee0a1-6901-4e24-9627-0aa5195c90fd) | `OrganizationTab.tsx` | sub-tabs, search + Invite, row role + `⋯` |
| Notifications settings | [grouped toggles](https://mobbin.com/screens/9d3d6e6e-a8a4-4097-92fc-14f702d82e74) | none | later; only if the API has preferences |
| Developer / API keys | [table](https://mobbin.com/screens/f5652b30-e34c-45c1-8cba-62fc4deb1f4a), [create restricted](https://mobbin.com/screens/23936333-71bd-4f92-a256-6c048f972212), [shown once](https://mobbin.com/screens/40f69422-1bdc-4355-8189-df2a7a1911ae) | API Keys tab | restyle; scopes grid only if the API has scopes |
| KPI cards + charts | [overview](https://mobbin.com/screens/0c190f4f-f8ff-4887-83b4-f5c5adc4047a), [summary row](https://mobbin.com/screens/d6c9d842-f05c-4b34-8781-c4e7f1c9666f), [home tiles](https://mobbin.com/screens/647eb31b-b5b8-4af5-bc99-0dab7dfc5d03) | `BillingStat`, recharts in Billing and Inference | restyle: label, big number, one-line context; black bars, dashed average |
| Empty state | [table](https://mobbin.com/screens/c04d2350-09ae-464e-90db-a060c1458f93), [upload](https://mobbin.com/screens/17f8a967-dc5b-48ae-9491-4e41ab754091), [with KPIs](https://mobbin.com/screens/271c0568-51ad-4c0c-ae33-7698605b0fc4) | voxel cube + "No sandboxes yet." | replace cube with title, line, one button |
| Toast | [bottom-left](https://mobbin.com/screens/81c7d1a0-4f1f-4907-87f0-d56326e0d892) | `toast.tsx` | restyle, move bottom-left |
| Dark mode | [home](https://mobbin.com/screens/4bcceb63-2afc-42cd-8c0a-12123af41a42), [table](https://mobbin.com/screens/22066dfc-a5da-4f43-9967-d1e5e6c561ee), [chart](https://mobbin.com/screens/973fa6a1-9e7f-4777-8429-66e9283ca007) | light and dark tokens in `ui.css` | retune both palettes to monochrome |

## 5. Information architecture

| Today (sidebar) | After |
| --- | --- |
| Sandboxes, Templates, Volumes, Inference, Runners, Browsers, Apps, Workers | Rail: Overview (new), Sandboxes, Templates, Volumes, Inference, Runners, Browsers, Apps (Workers nests under Apps if it fits) |
| API Keys, Secrets, Webhooks, Organization, Audit log, Billing, Account | Rail: Settings. Tabs: General · Billing · Members · Developer (API keys, webhooks) · Secrets · Audit log |
| Account footer, theme toggle, referrals | Avatar menu: Account, Referrals, Docs, Theme ›, Sign out |
| Workspace switcher in sidebar | Avatar menu "Teams", plus the team picker page pattern ([teams](https://mobbin.com/screens/2e66f626-c0f3-4fcc-b235-4b2b31d381d0)) |

Keep the `/dashboard#<tab>` hashes working: old hashes redirect to their new home.

## 6. Phases

One PR per row. Each PR is small enough for one review. Start each from current `origin/main` in a worktree.

| # | PR | Scope | Depends on |
| --- | --- | --- | --- |
| 0 | Brand decision | Sign-off on section 3's font and accent proposal; record in `BRAND.md` and `DESIGN_SYSTEM.md` | none |
| 1 | Split `page.tsx` | Move each tab out of the 10.4k-line `@ts-nocheck` `page.tsx` into its own file, no visual change. Without this every later PR fights one file | none |
| 2 | Tokens + primitives | Retune `ui.css` (both themes), restyle Button, Field, Menu, Select, Dialog, AlertDialog, Popover, Tabs, Toast | 0 |
| 3 | App shell | Hover-expand rail, top bar with search trigger, bell slot, avatar menu; IA from section 5 with hash redirects | 2 |
| 4 | DataTable | One table: sort, column menu, `⋯` row menu, bulk bar, empty state, skeleton rows. Adopt on Sandboxes first | 2 |
| 5 | Sheet | Sandbox detail and New sandbox in a right sheet, ↑ ↓ to move between rows, `Esc` closes | 4 |
| 6 | Remaining lists | Templates, Volumes, Runners, Browsers, Apps, Workers on DataTable + Sheet | 4, 5 |
| 7 | Settings | Settings route with tabs, `SettingsCard`, General and Account, danger zone with type-to-confirm | 2 |
| 8 | Members | Team Members / Pending Invitations, Invite dialog with role per row | 7 |
| 9 | Billing | KPI row, usage charts in the reference app style, plan panel as settings cards, invoices table | 4, 7 |
| 10 | Developer | API keys table, create dialog, shown-once dialog; webhooks and secrets on the same pattern | 4, 7 |
| 11 | Overview + ⌘K | New Overview (greeting, quick actions, KPI tiles); command menu over sandboxes, templates, volumes, settings | 3 |
| 12 | Notifications | Bell popover fed by the audit log; only if the API can mark read | 3 |
| 13 | Polish pass | Motion, keyboard, focus, reduced motion, phone width, both themes; accessibility audit | all |

## 7. How every PR is built

1. Pull the matching reference screens from this file. Search Mobbin again only for a component not listed here.
2. Load the frontend skills from the `kickoff` skill, in its order (direction, build, polish, `better-interface`).
   Run `animations-dev` for any motion.
3. Build against `components/ui/` tokens. No hard-coded hex values.
4. Screenshot desktop and phone width, light and dark. Put the reference screen beside each in the PR.
5. Run the sol loop, then the council. Every delegate's UI score must be 9/10 or higher.
6. Feature evidence per `AGENTS.md`: a giga check for any changed flow (for example
   `dashboard.sandbox_sheet_opens`), and the before/after metric from section 1.

## 8. Risks

| Risk | Mitigation |
| --- | --- |
| `page.tsx` is 10.4k lines with `@ts-nocheck` | Phase 1 splits it before any visual work |
| Brand drift from the landing site | Phase 0 decision; the landing keeps its own system (`landing.css`) |
| Hash links break | Redirect table in phase 3, tested |
| AGPL contamination | Re-implement from screenshots only; reviewers check for copied source |
| Hover-expand rail hides labels from keyboard and touch users | Rail expands on focus too; a pin toggle; labels as tooltips when collapsed |
| Losing Platinum's dense power-user info (ids, regions) | Mono for ids and numbers; column menu keeps everything one click away |
