'use client';

// Dropdown menu (roving focus, typeahead, submenus, Escape, focus return to the trigger).

import { CaretDown as ChevronDown } from '@phosphor-icons/react';
import type { ComponentProps, MouseEvent, ReactElement, ReactNode } from 'react';
import {
  Menu as BaseMenu, MenuCheckboxItem as BaseMenuCheckboxItem, MenuGroup as BaseMenuGroup, MenuItem as BaseMenuItem,
  MenuPopup, MenuRadioGroup as BaseMenuRadioGroup, MenuRadioItem as BaseMenuRadioItem, MenuSeparator as BaseMenuSeparator,
  MenuSub as BaseMenuSub, MenuSubPopup, MenuSubTrigger as BaseMenuSubTrigger, MenuTrigger as BaseMenuTrigger,
} from '@/components/base/menu';
import { Button, type ButtonProps } from './button';
import { cx } from './cx';
import { Kbd } from './data';
import { usePortalContainer } from './portal';

export const Menu = BaseMenu;
export const MenuGroup = BaseMenuGroup;
export const MenuRadioGroup = BaseMenuRadioGroup;
export const MenuSub = BaseMenuSub;

/** `asChild`: the child element becomes the trigger. */
export function MenuTrigger({ asChild, children, ...rest }: ComponentProps<typeof BaseMenuTrigger> & { asChild?: boolean }) {
  return asChild ? <BaseMenuTrigger render={children as ReactElement} {...rest} /> : <BaseMenuTrigger {...rest}>{children}</BaseMenuTrigger>;
}

type ContentProps = Omit<ComponentProps<typeof MenuPopup>, 'className'> & { className?: string };

export function MenuContent({ className, children, align = 'start', sideOffset = 4, ...rest }: ContentProps) {
  const container = usePortalContainer();
  return (
    <MenuPopup align={align} sideOffset={sideOffset} portalProps={{ container }} className={cx('ui-menu', className)} {...rest}>
      {children}
    </MenuPopup>
  );
}

/** A shortcut is one key ('T') or a chord (['⌘', 'K'] or '⌘ K'); each key renders as a keycap. */
type Shortcut = string | string[];
const keysOf = (s: Shortcut) => (Array.isArray(s) ? s : s.split(/\s+|\+/).filter(Boolean));
function ShortcutKeys({ shortcut }: { shortcut: Shortcut }) {
  return (
    <span className="ui-menu-shortcut ms-auto inline-flex items-center ps-[16px] text-[12px] tracking-[.04em] text-muted-foreground" aria-hidden>
      <Kbd keys={keysOf(shortcut)} />
    </span>
  );
}

const DANGER = 'text-destructive data-highlighted:bg-[color-mix(in_srgb,var(--ui-danger)_12%,var(--ui-surface))] data-highlighted:text-destructive';

/** onSelect runs when the item is chosen (click, Enter or Space). */
type ItemProps = Omit<ComponentProps<typeof BaseMenuItem>, 'className'> & {
  className?: string; shortcut?: Shortcut; danger?: boolean; icon?: ReactNode; onSelect?: (e: MouseEvent<HTMLElement>) => void;
};

export function MenuItem({ className, children, shortcut, danger, icon, onSelect, onClick, ...rest }: ItemProps) {
  return (
    <BaseMenuItem className={cx('ui-menu-item', danger && DANGER, className)} data-danger={danger ? '' : undefined}
      onClick={(e: MouseEvent<HTMLElement>) => { onClick?.(e as never); onSelect?.(e); }} {...rest}>
      {icon}
      <span>{children}</span>
      {shortcut && <ShortcutKeys shortcut={shortcut} />}
    </BaseMenuItem>
  );
}

export function MenuCheckboxItem({ className, children, shortcut, ...rest }: Omit<ComponentProps<typeof BaseMenuCheckboxItem>, 'className'> & { className?: string; shortcut?: Shortcut }) {
  return (
    <BaseMenuCheckboxItem className={cx('ui-menu-item', className)} {...rest}>
      <span>{children}</span>
      {shortcut && <ShortcutKeys shortcut={shortcut} />}
    </BaseMenuCheckboxItem>
  );
}

export function MenuRadioItem({ className, children, ...rest }: Omit<ComponentProps<typeof BaseMenuRadioItem>, 'className'> & { className?: string }) {
  return (
    <BaseMenuRadioItem className={cx('ui-menu-item', className)} {...rest}>
      <span>{children}</span>
    </BaseMenuRadioItem>
  );
}

export function MenuSubTrigger({ className, children, icon, ...rest }: Omit<ComponentProps<typeof BaseMenuSubTrigger>, 'className'> & { className?: string; icon?: ReactNode }) {
  return (
    <BaseMenuSubTrigger className={cx('ui-menu-item', className)} {...rest}>
      {icon}
      <span>{children}</span>
    </BaseMenuSubTrigger>
  );
}

export function MenuSubContent({ className, children, ...rest }: Omit<ComponentProps<typeof MenuSubPopup>, 'className'> & { className?: string }) {
  const container = usePortalContainer();
  return (
    <MenuSubPopup sideOffset={2} portalProps={{ container }} className={cx('ui-menu', className)} {...rest}>
      {children}
    </MenuSubPopup>
  );
}

/** A heading row inside a menu: not focusable, not an item. */
export const MenuLabel = ({ className, ...rest }: ComponentProps<'div'>) =>
  <div className={cx('ui-menu-label px-[10px] pt-[8px] pb-[4px] text-[11px] uppercase tracking-[.06em] text-muted-foreground', className)} {...rest} />;

export const MenuSeparator = ({ className, ...rest }: Omit<ComponentProps<typeof BaseMenuSeparator>, 'className'> & { className?: string }) =>
  <BaseMenuSeparator className={cx('ui-menu-sep', className)} {...rest} />;

/** The main action plus a menu of related ones. The chevron is its own button with its own name. */
export function SplitButton({
  children, menuLabel, menu, variant = 'primary', size = 'md', ...rest
}: ButtonProps & { menuLabel: string; menu: ReactNode }) {
  return (
    <div className="ui-split">
      <Button variant={variant} size={size} {...rest}>{children}</Button>
      <Menu>
        <MenuTrigger asChild>
          <Button variant={variant} size={size} icon aria-label={menuLabel} disabled={rest.disabled}>
            <ChevronDown strokeWidth={1.5} />
          </Button>
        </MenuTrigger>
        <MenuContent align="end">{menu}</MenuContent>
      </Menu>
    </div>
  );
}
