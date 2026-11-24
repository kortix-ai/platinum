'use client';

// Dropdown menu on Radix (roving focus, typeahead, submenus, Escape, focus return to the trigger).

import * as M from '@radix-ui/react-dropdown-menu';
import { Check, CaretDown as ChevronDown, CaretRight as ChevronRight } from '@phosphor-icons/react';
import type { ComponentProps, ReactNode } from 'react';
import { Button, type ButtonProps } from './button';
import { cx } from './cx';
import { Kbd } from './data';
import { usePortalContainer } from './portal';

export const Menu = M.Root;
export const MenuTrigger = M.Trigger;
export const MenuGroup = M.Group;
export const MenuRadioGroup = M.RadioGroup;
export const MenuSub = M.Sub;

export function MenuContent({ className, children, align = 'start', sideOffset = 4, ...rest }: ComponentProps<typeof M.Content>) {
  const container = usePortalContainer();
  return (
    <M.Portal container={container}>
      <M.Content align={align} sideOffset={sideOffset} collisionPadding={8} loop
        className={cx('ui-layer ui-menu ui-motion', className)} {...rest}>
        {children}
      </M.Content>
    </M.Portal>
  );
}

/** A shortcut is one key ('T') or a chord (['⌘', 'K'] or '⌘ K'); each key renders as a keycap. */
type Shortcut = string | string[];
const keysOf = (s: Shortcut) => (Array.isArray(s) ? s : s.split(/\s+|\+/).filter(Boolean));
function ShortcutKeys({ shortcut }: { shortcut: Shortcut }) {
  return <span className="ui-menu-shortcut" aria-hidden><Kbd keys={keysOf(shortcut)} /></span>;
}

type ItemProps = ComponentProps<typeof M.Item> & { shortcut?: Shortcut; danger?: boolean; icon?: ReactNode };

export function MenuItem({ className, children, shortcut, danger, icon, ...rest }: ItemProps) {
  return (
    <M.Item className={cx('ui-menu-item', className)} data-danger={danger ? '' : undefined} {...rest}>
      {icon}
      <span>{children}</span>
      {shortcut && <ShortcutKeys shortcut={shortcut} />}
    </M.Item>
  );
}

export function MenuCheckboxItem({ className, children, shortcut, ...rest }: ComponentProps<typeof M.CheckboxItem> & { shortcut?: Shortcut }) {
  return (
    <M.CheckboxItem className={cx('ui-menu-item', className)} data-inset="" {...rest}>
      <M.ItemIndicator className="ui-option-check"><Check strokeWidth={2} /></M.ItemIndicator>
      <span>{children}</span>
      {shortcut && <ShortcutKeys shortcut={shortcut} />}
    </M.CheckboxItem>
  );
}

export function MenuRadioItem({ className, children, ...rest }: ComponentProps<typeof M.RadioItem>) {
  return (
    <M.RadioItem className={cx('ui-menu-item', className)} data-inset="" {...rest}>
      <M.ItemIndicator className="ui-option-check"><Check strokeWidth={2} /></M.ItemIndicator>
      <span>{children}</span>
    </M.RadioItem>
  );
}

export function MenuSubTrigger({ className, children, icon, ...rest }: ComponentProps<typeof M.SubTrigger> & { icon?: ReactNode }) {
  return (
    <M.SubTrigger className={cx('ui-menu-item', className)} {...rest}>
      {icon}
      <span>{children}</span>
      <ChevronRight className="ui-menu-shortcut" style={{ paddingLeft: 0 }} strokeWidth={1.5} aria-hidden />
    </M.SubTrigger>
  );
}

export function MenuSubContent({ className, children, ...rest }: ComponentProps<typeof M.SubContent>) {
  const container = usePortalContainer();
  return (
    <M.Portal container={container}>
      <M.SubContent sideOffset={2} alignOffset={-5} collisionPadding={8} loop
        className={cx('ui-layer ui-menu ui-motion', className)} {...rest}>
        {children}
      </M.SubContent>
    </M.Portal>
  );
}

export const MenuLabel = ({ className, ...rest }: ComponentProps<typeof M.Label>) =>
  <M.Label className={cx('ui-menu-label', className)} {...rest} />;

export const MenuSeparator = ({ className, ...rest }: ComponentProps<typeof M.Separator>) =>
  <M.Separator className={cx('ui-menu-sep', className)} {...rest} />;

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
