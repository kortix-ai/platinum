'use client';

// The signed-in dashboard shell, per docs/internal/dashboard-redesign.md: a rail that is open (icon + label, 240px)
// or collapsed (icons, 56px) by the user's choice and stays that way, a top bar with the ⌘K search trigger, and the
// command menu itself. Styles: ./shell.css (`dx-*`).
//
// One workspace menu at the foot of the rail holds both the organization and the account: the trigger is the active
// organization (tile, name, chevron); the menu opens on that organization (settings, invite, billing), then the
// signed-in person's organizations under their email (switch, create), then their own settings (account, theme),
// then Sign out. There is no separate avatar menu in the top bar.
//
// Collapsed, the rail also opens while the pointer rests on it (or keyboard focus is in it): an overlay over the page,
// not a pinned state, so nothing under it moves. It stays open while its organization menu is open and closes when the
// pointer and the menu have both left. The toggle (logo row) or ⌘B pins it open or collapsed, remembered per browser.
// The command menu opens and closes with no animation: it is a keyboard surface used many times a day.

import { Dialog as D } from '@base-ui/react/dialog';
import {
  BookOpenText, CaretDown, Check, CaretUpDown as ChevronsUpDown, Command, CreditCard, Gear, SignOut as LogOut, List as MenuIcon, Moon, Plus,
  MagnifyingGlass as Search, Sun, UserCircle, UserPlus,
} from '@phosphor-icons/react';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { PtMark, PtWordmark } from '@/components/brand';
import { Avatar } from './Avatar';
import { Button } from '@/components/ui/button';
import { Field, Input } from '@/components/ui/field';
import {
  Menu, MenuContent, MenuItem, MenuLabel, MenuRadioGroup, MenuRadioItem, MenuSeparator,
  MenuSub, MenuSubContent, MenuSubTrigger, MenuTrigger,
} from '@/components/ui/menu';
import { Dialog, DialogContent, Tooltip, TooltipProvider } from '@/components/ui/overlay';
import { usePortalContainer } from '@/components/ui/portal';

/** `sub`: pages nested under this row, shown while it is open (Runners). */
export type NavItem = { key: string; label: string; icon: ReactNode; sub?: ReactNode };
export type Org = { id: string; name: string; role?: string; personal?: boolean };

const ROLE_LABEL: Record<string, string> = { owner: 'Owner', admin: 'Admin', member: 'Member', viewer: 'Viewer' };
const roleLabel = (role?: string | null) => (role ? ROLE_LABEL[role] ?? role[0].toUpperCase() + role.slice(1) : null);

const initialsOf = (name?: string | null) =>
  (name || '?').trim().split(/\s+/).slice(0, 2).map(w => w[0]?.toUpperCase() ?? '').join('') || '?';

/* ── rail ─────────────────────────────────────────────────────────────────── */

/** The sidebar toggle glyph: a panel with its left column ruled off. */
export function SidebarIcon({ size = 16 }: { size?: number }) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width={size} height={size} viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="2.25" aria-hidden="true" className="dx-rtl-flip">
      <rect x="2.625" y="3.625" width="18.75" height="16.75" strokeLinejoin="miter" />
      <path d="M9.25 3.625v16.75" strokeLinecap="square" />
    </svg>
  );
}

const RAIL_KEY = 'pt-rail';

/** Open or collapsed, remembered per browser. Open by default. ⌘B / Ctrl+B toggles it. */
export function useRailExpanded(): [boolean, () => void] {
  const [expanded, setExpanded] = useState(true);
  useEffect(() => {
    try { if (localStorage.getItem(RAIL_KEY) === 'collapsed') setExpanded(false); } catch {}
  }, []);
  const toggle = useCallback(() => {
    setExpanded(v => {
      try { localStorage.setItem(RAIL_KEY, v ? 'collapsed' : 'expanded'); } catch {}
      return !v;
    });
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'b') {
        const t = e.target as HTMLElement | null;
        if (t?.closest('input, textarea, [contenteditable="true"]')) return;   // ⌘B stays bold in an editor
        e.preventDefault();
        toggle();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [toggle]);
  return [expanded, toggle];
}

/** A rail row. Collapsed, its label moves into a tooltip on the right. */
/** True on Apple platforms, where the modifier is ⌘; everywhere else it is Ctrl. Decided after mount, so the server
 *  render and the first client render agree (both say Ctrl until the browser is known). */
export function useIsMac() {
  const [mac, setMac] = useState(false);
  useEffect(() => {
    const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
    setMac(/mac|iphone|ipad|ipod/i.test(nav.userAgentData?.platform || nav.platform || nav.userAgent));
  }, []);
  return mac;
}

/** A modifier shortcut, written the platform's way: the ⌘ glyph (a real icon, sized to the letter) and the key on
 *  a Mac, "Ctrl K" everywhere else. `keys` is the letter, e.g. "K". */
export function ShortcutKeys({ keys, className }: { keys: string; className?: string }) {
  const mac = useIsMac();
  return (
    <kbd className={'dx-keys ' + (className || '')} aria-hidden>
      {mac ? <Command size={13} weight="bold" aria-hidden /> : <span>Ctrl</span>}
      <span>{keys}</span>
    </kbd>
  );
}

function TipKeys({ label, keys }: { label: string; keys: string }) {
  // keys like "⌘B": the letter after the modifier is drawn the platform's way.
  return <span className="dx-tip">{label}<ShortcutKeys keys={keys.replace('⌘', '')} className="dx-tip-kbd" /></span>;
}

// Always the same tree: swapping a Tooltip for a fragment when the rail peeks open would unmount the focused button.
function RailTip({ show, label, children }: { show: boolean; label: ReactNode; children: ReactNode }) {
  return <Tooltip content={label} side="right" disabled={!show}>{children as never}</Tooltip>;
}

export function Rail({
  items, tab, onTab, footer, expanded, onToggle, mobileOpen, onMobileClose,
  orgs, activeOrgId, onSwitchOrg, onCreateOrg, orgCap, orgOwned, orgCapReached, user, orgRole, theme, onSetTheme, onLogout,
}: {
  items: NavItem[];
  tab: string;
  onTab: (key: string) => void;
  /** Rows under the nav. A row with `href` is a link (Docs, PTXP); without one it is a dashboard tab (Referrals).
   *  `meta` is a quiet tag on the right of the label. */
  footer?: Array<{ key: string; label: string; icon: ReactNode; href?: string; external?: boolean; meta?: string }>;
  /** A section's own navigation (Runners) that replaces the main list while that section is open. It needs its
   *  labels, so the rail shows open while it is there. */
  expanded: boolean;
  onToggle: () => void;
  mobileOpen: boolean;
  onMobileClose: () => void;
  orgs: Org[];
  activeOrgId?: string | null;
  onSwitchOrg: (id: string) => void;
  onCreateOrg: (name: string) => Promise<void> | void;
  orgCap: number | null;
  orgOwned: number;
  orgCapReached: boolean;
  /** The signed-in person: their email heads the organization list. */
  user?: { name?: string | null; email?: string | null; image?: string | null } | null;
  /** Their role in the active organization, shown under its name. */
  orgRole?: string | null;
  theme: 'light' | 'dark';
  onSetTheme: (t: 'light' | 'dark') => void;
  onLogout: () => void;
}) {
  const open = expanded;
  const collapsed = !open;

  // Peek: the collapsed rail shown open while hovered or focused. Pointer intent waits 100ms so passing over the rail
  // on the way somewhere else does nothing; leaving waits 120ms so a diagonal exit toward a menu does not drop it.
  const railRef = useRef<HTMLElement>(null);
  const [peek, setPeek] = useState(false);
  const menuOpen = useRef(false);
  const timer = useRef<number | undefined>(undefined);
  const clearTimer = () => { if (timer.current !== undefined) { window.clearTimeout(timer.current); timer.current = undefined; } };
  useEffect(() => { if (!collapsed) setPeek(false); }, [collapsed]);
  useEffect(() => clearTimer, []);
  const stillHere = () => !!railRef.current && (railRef.current.matches(':hover') || railRef.current.matches(':focus-within'));
  const onPointerEnter = (e: React.PointerEvent) => {
    if (!collapsed || mobileOpen || e.pointerType !== 'mouse') return;
    clearTimer();
    timer.current = window.setTimeout(() => setPeek(true), 100);
  };
  const onPointerLeave = (e: React.PointerEvent) => {
    if (e.pointerType !== 'mouse') return;
    clearTimer();
    if (menuOpen.current) return;
    timer.current = window.setTimeout(() => { if (!menuOpen.current) setPeek(false); }, 120);
  };
  const onFocus = (e: React.FocusEvent) => {
    if (collapsed && !mobileOpen && (e.target as HTMLElement).matches(':focus-visible')) setPeek(true);
  };
  const onBlur = (e: React.FocusEvent) => {
    if (menuOpen.current || railRef.current?.contains(e.relatedTarget as Node | null)) return;
    if (!railRef.current?.matches(':hover')) setPeek(false);
  };
  const onMenuOpenChange = (o: boolean) => {
    menuOpen.current = o;
    if (!o && !stillHere()) setPeek(false);
  };
  const showing = open || peek || mobileOpen;         // labels visible (the phone drawer is always open inside)
  const iconOnly = !showing;
  const activeOrg = orgs.find(o => o.id === activeOrgId);
  const manyOrgs = orgs.length > 1;
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const submit = async () => {
    const n = name.trim();
    if (!n) return;
    setCreating(false); setName('');
    await onCreateOrg(n);
  };
  const toggleLabel = open ? 'Collapse sidebar' : peek ? 'Keep sidebar open' : 'Expand sidebar';
  // Which nested lists the person folded or unfolded by hand; unset follows the open tab.
  const [openSub, setOpenSub] = useState<Record<string, boolean>>({});

  return (
    <TooltipProvider>
      <div className="dx-scrim" data-open={mobileOpen ? '' : undefined} onClick={onMobileClose} aria-hidden />
      <aside ref={railRef} className="dx-rail" aria-label="Main"
        data-expanded={open ? '' : undefined} data-peek={peek ? '' : undefined} data-open={mobileOpen ? '' : undefined}
        onPointerEnter={onPointerEnter} onPointerLeave={onPointerLeave} onFocus={onFocus} onBlur={onBlur}
        onKeyDown={(e) => { if (e.key === 'Escape' && peek && !menuOpen.current) { setPeek(false); (document.activeElement as HTMLElement | null)?.blur(); } }}>
        <div className="dx-rail-panel">
        <div className="dx-rail-head">
          {/* Always the same row: the brand on the left, the sidebar toggle on the right. Collapsed, only the mark shows
              (the rail expands on hover or focus, and the toggle appears with it); the link stays mounted, so focus holds. */}
          <a href="/dashboard#sandboxes" className="dx-rail-brand" aria-label="Platinum home"
            onClick={(e) => { e.preventDefault(); onTab('sandboxes'); onMobileClose(); }}>
            <PtMark size={14} />
            <span className="dx-rail-wordmark"><PtWordmark size={12} /></span>
          </a>
          {showing && (
            <Tooltip content={<TipKeys label={toggleLabel} keys="⌘B" />} side="right">
              <button type="button" className="dx-rail-toggle" aria-label={toggleLabel} aria-expanded={open} onClick={onToggle}>
                <SidebarIcon />
              </button>
            </Tooltip>
          )}
        </div>

        {/* The organization switcher: which organization every page below acts on, and its own settings. */}
        <div className="dx-rail-org">
          <Menu onOpenChange={onMenuOpenChange}>
            <MenuTrigger asChild>
              <button type="button" className="dx-rail-item dx-rail-team"
                aria-label={`${activeOrg?.name ?? 'No organization'}: switch organization`}>
                <span className="dx-rail-icon" aria-hidden><span className="dx-team-tile">{initialsOf(activeOrg?.name)}</span></span>
                <span className="dx-rail-label">{activeOrg?.name ?? 'No organization'}</span>
                <ChevronsUpDown className="dx-rail-chev" size={14} strokeWidth={1.75} aria-hidden />
              </button>
            </MenuTrigger>
            {/* Open or peeking: the menu drops from the row. Icon-only: it opens beside the tile. */}
            <MenuContent side={showing ? 'bottom' : 'right'} align="start" sideOffset={showing ? 6 : 10}
              className="dx-menu dx-ws-menu">
              <MenuLabel className="dx-ws-email">Organizations</MenuLabel>
              {orgs.map(o => {
                const current = o.id === activeOrgId;
                return (
                  <MenuItem key={o.id} className="dx-org-item" aria-current={current ? 'true' : undefined}
                    icon={<span className="dx-team-tile dx-team-tile-sm" aria-hidden>{initialsOf(o.name)}</span>}
                    onSelect={() => { if (!current) onSwitchOrg(o.id); }}>
                    <span className="dx-menu-org-name">{o.name}</span>
                    {o.personal && <span className="dx-menu-meta">Personal</span>}
                    {/* A check marks the current one only when there is a choice to make. */}
                    {manyOrgs && <Check className="dx-org-check" data-on={current ? '' : undefined} size={14} strokeWidth={2} aria-hidden />}
                  </MenuItem>
                );
              })}
              {/* At the cap the item stays and says why: a control that vanishes reads as a missing feature. */}
              <MenuItem disabled={orgCapReached} className="dx-ws-create" icon={<Plus size={15} strokeWidth={1.75} />}
                onSelect={() => { if (!orgCapReached) setCreating(true); }}>
                New organization
                {orgCapReached && orgCap != null && <span className="dx-menu-meta"> {orgOwned}/{orgCap}</span>}
              </MenuItem>
              {orgCapReached && orgCap != null && (
                <div className="dx-menu-note">Limit of {orgCap} reached. Delete one to create another.</div>
              )}
              <MenuSeparator />
              <MenuItem icon={<Gear size={15} strokeWidth={1.5} />} onSelect={() => onTab('organization')}>Settings</MenuItem>
              <MenuItem icon={<UserPlus size={15} strokeWidth={1.5} />} onSelect={() => onTab('organization')}>Invite members</MenuItem>
              <MenuItem icon={<CreditCard size={15} strokeWidth={1.5} />} onSelect={() => onTab('billing')}>Billing</MenuItem>
            </MenuContent>
          </Menu>
        </div>

        <nav className="dx-rail-nav">
          {items.map(it => {
            const row = (
              <RailTip key={it.key} show={iconOnly} label={it.label}>
                <button type="button" className="dx-rail-item"
                  aria-current={tab === it.key ? 'page' : undefined}
                  aria-label={iconOnly ? it.label : undefined}
                  onClick={() => { onTab(it.key); if (it.sub) setOpenSub(o => ({ ...o, [it.key]: true })); }}>
                  <span className="dx-rail-icon" aria-hidden>{it.icon}</span>
                  <span className="dx-rail-label">{it.label}</span>
                </button>
              </RailTip>
            );
            if (!it.sub) return row;
            // A row with pages under it: the row opens the page, the caret folds the list. Folded by default, and
            // unfolded while its tab is open, unless the person folded it. The icon-only rail shows the row alone.
            const subOpen = showing && (openSub[it.key] ?? tab === it.key);
            const id = `dx-sub-${it.key}`;
            return (
              <div key={it.key} className="dx-rail-group">
                <div className="dx-rail-group-row">
                  {row}
                  {showing && (
                    <button type="button" className="dx-rail-caret" aria-expanded={subOpen} aria-controls={id}
                      aria-label={`${subOpen ? 'Hide' : 'Show'} ${it.label} pages`}
                      onClick={() => setOpenSub(o => ({ ...o, [it.key]: !subOpen }))}>
                      <CaretDown size={14} weight="bold" aria-hidden />
                    </button>
                  )}
                </div>
                {subOpen && <div id={id}>{it.sub}</div>}
              </div>
            );
          })}
        </nav>

        <div className="dx-rail-foot">
          {footer?.map(f => {
            const inner = (
              <>
                <span className="dx-rail-icon" aria-hidden>{f.icon}</span>
                <span className="dx-rail-label">{f.label}</span>
                {f.meta && <span className="dx-rail-meta">{f.meta}</span>}
              </>
            );
            return (
              <RailTip key={f.key} show={iconOnly} label={f.label}>
                {f.href ? (
                  <a href={f.href} className="dx-rail-item" aria-label={iconOnly ? f.label : undefined}
                    {...(f.external ? { target: '_blank', rel: 'noopener' } : {})}>{inner}</a>
                ) : (
                  <button type="button" className="dx-rail-item" aria-label={iconOnly ? f.label : undefined}
                    aria-current={tab === f.key ? 'page' : undefined} onClick={() => onTab(f.key)}>{inner}</button>
                )}
              </RailTip>
            );
          })}

          {/* The signed-in person: their picture and name; the menu holds their own settings. */}
          <Menu onOpenChange={onMenuOpenChange}>
            <MenuTrigger asChild>
              <button type="button" className="dx-rail-item dx-rail-team dx-rail-user"
                aria-label={`${user?.name || user?.email || 'Account'}: account menu`}>
                <span className="dx-rail-icon" aria-hidden><Avatar user={user} size={20} className="dx-rail-avatar" /></span>
                <span className="dx-rail-label">{user?.name || user?.email || 'Account'}</span>
                <ChevronsUpDown className="dx-rail-chev" size={14} strokeWidth={1.75} aria-hidden />
              </button>
            </MenuTrigger>
            {/* Open or peeking: the menu rises from the row. Icon-only: it opens beside the picture. */}
            <MenuContent side={showing ? 'top' : 'right'} align={showing ? 'start' : 'end'} sideOffset={showing ? 6 : 10}
              className="dx-menu dx-ws-menu">
              <div className="dx-ws-head">
                <Avatar user={user} size={32} className="shrink-0" />
                <span className="dx-ws-head-text">
                  <span className="dx-ws-head-name">{user?.name || user?.email || 'Account'}</span>
                  {user?.name && user?.email && <span className="dx-ws-head-sub dx-ws-head-email">{user.email}</span>}
                </span>
              </div>
              <MenuSeparator />
              <MenuItem icon={<UserCircle size={15} strokeWidth={1.5} />} onSelect={() => onTab('account')}>Account</MenuItem>
              <MenuSub>
                <MenuSubTrigger icon={theme === 'dark' ? <Moon size={15} strokeWidth={1.5} /> : <Sun size={15} strokeWidth={1.5} />}>
                  Theme <span className="dx-menu-meta dx-cap">{theme}</span>
                </MenuSubTrigger>
                <MenuSubContent className="dx-menu">
                  <MenuRadioGroup value={theme} onValueChange={(v: string) => onSetTheme(v as 'light' | 'dark')}>
                    <MenuRadioItem value="light">Light</MenuRadioItem>
                    <MenuRadioItem value="dark">Dark</MenuRadioItem>
                  </MenuRadioGroup>
                </MenuSubContent>
              </MenuSub>
              <MenuSeparator />
              <MenuItem className="dx-ws-logout" icon={<LogOut size={15} strokeWidth={1.5} />} onSelect={onLogout}>Sign out</MenuItem>
            </MenuContent>
          </Menu>
        </div>
        </div>
      </aside>

      <Dialog open={creating} onOpenChange={(o) => { setCreating(o); if (!o) setName(''); }}>
        <DialogContent title="Create organization"
          description="Sandboxes, templates, and billing are scoped per organization."
          actions={<Button variant="primary" onClick={submit} disabled={!name.trim()} className="dx-btn-block">Create</Button>}>
          <Field label="Name">
            <Input autoFocus value={name} placeholder="Acme Inc."
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') submit(); }} />
          </Field>
        </DialogContent>
      </Dialog>
    </TooltipProvider>
  );
}

/* ── top bar ──────────────────────────────────────────────────────────────── */

export function TopBar({ title, onOpenNav, onOpenCommand, docsHref }: {
  title: string;
  onOpenNav: () => void;
  onOpenCommand: () => void;
  /** This page's docs page; the Docs button shows only when there is one. */
  docsHref?: string | null;
}) {
  const isMac = useIsMac();
  return (
    <header className="dx-top">
      <button type="button" className="dx-icon-btn dx-only-mobile" onClick={onOpenNav} aria-label="Open navigation">
        <MenuIcon size={18} strokeWidth={1.5} />
      </button>
      {/* The page names itself through the rail's current item; the heading stays for assistive tech. */}
      <h1 className="sr-only">{title}</h1>
      <button type="button" className="dx-search" onClick={onOpenCommand} aria-keyshortcuts={isMac ? 'Meta+K' : 'Control+K'}>
        <Search className="dx-search-icon" size={16} strokeWidth={1.75} aria-hidden />
        <span className="dx-search-text">Find anything…</span>
        <ShortcutKeys keys="K" className="dx-kbd" />
      </button>
      {docsHref && (
        <Button variant="secondary" className="dx-top-docs" {...({ render: <a href={docsHref} target="_blank" rel="noopener noreferrer" /> } as object)}
          aria-label={`${title} docs (opens in a new tab)`}>
          <BookOpenText size={16} aria-hidden />
          Docs
        </Button>
      )}
    </header>
  );
}

/* ── command menu (⌘K) ────────────────────────────────────────────────────── */

export type Command = { id: string; label: string; group: string; icon?: ReactNode; hint?: string; keywords?: string; run: () => void };

/** ⌘K / Ctrl+K toggles it from anywhere on the page. */
export function useCommandShortcut(setOpen: (fn: (o: boolean) => boolean) => void) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setOpen(o => !o);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [setOpen]);
}

export function CommandMenu({ open, onOpenChange, commands }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  commands: Command[];
}) {
  const container = usePortalContainer();
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  const results = useMemo(() => {
    const needle = q.trim().toLowerCase();
    if (!needle) return commands;
    return commands.filter(c => (c.label + ' ' + c.group + ' ' + (c.keywords ?? '')).toLowerCase().includes(needle));
  }, [q, commands]);

  useEffect(() => { setActive(0); }, [q, open]);
  useEffect(() => { if (!open) setQ(''); }, [open]);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const run = useCallback((c?: Command) => {
    if (!c) return;
    onOpenChange(false);
    c.run();
  }, [onOpenChange]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive(i => Math.min(i + 1, results.length - 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(i => Math.max(i - 1, 0)); }
    else if (e.key === 'Enter') { e.preventDefault(); run(results[active]); }
  };

  // Group in first-seen order, keeping one flat index for keyboard movement.
  const groups: Array<[string, Array<{ c: Command; i: number }>]> = [];
  results.forEach((c, i) => {
    let g = groups.find(([name]) => name === c.group);
    if (!g) { g = [c.group, []]; groups.push(g); }
    g[1].push({ c, i });
  });

  return (
    <D.Root open={open} onOpenChange={onOpenChange}>
      <D.Portal container={container}>
        <D.Backdrop className="dx-cmd-scrim" />
        <D.Popup className="dx-cmd" aria-describedby={undefined} onKeyDown={onKeyDown}>
          <D.Title className="sr-only">Command menu</D.Title>
          <input className="dx-cmd-input" autoFocus value={q} onChange={(e) => setQ(e.target.value)}
            placeholder="Type a command or search…" aria-label="Search commands"
            role="combobox" aria-expanded aria-controls="dx-cmd-list"
            aria-activedescendant={results[active] ? `dx-cmd-${results[active].id}` : undefined} />
          <div className="dx-cmd-list" id="dx-cmd-list" role="listbox" ref={listRef}>
            {results.length === 0 && <div className="dx-cmd-empty">No results for “{q}”.</div>}
            {groups.map(([name, rows]) => (
              <div key={name} role="group" aria-label={name}>
                <div className="dx-cmd-group">{name}</div>
                {rows.map(({ c, i }) => (
                  <div key={c.id} id={`dx-cmd-${c.id}`} role="option" aria-selected={i === active} data-index={i}
                    className="dx-cmd-item" onMouseMove={() => setActive(i)} onClick={() => run(c)}>
                    {c.icon && <span className="dx-cmd-icon" aria-hidden>{c.icon}</span>}
                    <span className="dx-cmd-label">{c.label}</span>
                    {c.hint && <span className="dx-cmd-hint">{c.hint}</span>}
                  </div>
                ))}
              </div>
            ))}
          </div>
          <div className="dx-cmd-foot" aria-hidden>
            <span className="dx-cmd-foot-mark"><PtMark size={10} /></span>
            <span className="dx-cmd-keys"><kbd>↑</kbd><kbd>↓</kbd> to move <kbd>↵</kbd> to open <kbd>esc</kbd> to close</span>
          </div>
        </D.Popup>
      </D.Portal>
    </D.Root>
  );
}
