'use client';

// Tabs, tooltip, popover, dialog and alert dialog: focus trap and return, Escape, scroll lock,
// roving focus in the tab list, aria wiring. Layers enter in 220ms and leave in 140ms (ui.css .ui-motion).

import { X } from '@phosphor-icons/react';
import { useEffect, useId, useRef, useState, type ComponentProps, type ReactElement, type ReactNode } from 'react';
import { AlertDialog as BaseAlertDialog, AlertDialogClose, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogPopup, AlertDialogTitle, AlertDialogTrigger as BaseAlertDialogTrigger } from '@/components/base/alert-dialog';
import { Dialog as BaseDialog, DialogClose as BaseDialogClose, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle, DialogTrigger as BaseDialogTrigger } from '@/components/base/dialog';
import { Popover as BasePopover, PopoverClose as BasePopoverClose, PopoverPopup, PopoverTrigger as BasePopoverTrigger } from '@/components/base/popover';
import { Tabs as BaseTabs, TabsList as BaseTabsList, TabsPanel, TabsTab } from '@/components/base/tabs';
import { Tooltip as BaseTooltip, TooltipPopup, TooltipProvider as BaseTooltipProvider, TooltipTrigger } from '@/components/base/tooltip';
import { Button } from './button';
import { cx } from './cx';
import { usePortalContainer } from './portal';

/* ── tabs ─────────────────────────────────────────────────────────────────── */

export const Tabs = BaseTabs;
export const TabsList = ({ className, ...rest }: ComponentProps<typeof BaseTabsList>) =>
  <BaseTabsList className={cx('ui-tabs-list', className as string)} {...rest} />;
export const Tab = ({ className, ...rest }: ComponentProps<typeof TabsTab>) =>
  <TabsTab className={cx('ui-tab', className as string)} {...rest} />;
export const TabPanel = ({ className, ...rest }: ComponentProps<typeof TabsPanel>) =>
  <TabsPanel className={cx('ui-tab-panel', className as string)} {...rest} />;

/* ── tooltip ──────────────────────────────────────────────────────────────── */

/** Mount once near the root: the first tooltip waits 400ms, its neighbours open at once. */
export const TooltipProvider = ({ children }: { children: ReactNode }) =>
  <BaseTooltipProvider delay={400} timeout={300}>{children}</BaseTooltipProvider>;

/**
 * A short label for a control that has no visible text (an icon button) or a shortcut hint.
 * Never the only place a fact lives: a tooltip does not open on touch.
 */
export function Tooltip({ content, children, side = 'top', disabled = false }: {
  content: ReactNode; children: ReactNode; side?: 'top' | 'bottom' | 'left' | 'right';
  /** Keeps the tooltip closed without unmounting the trigger, so a focused control stays focused. */
  disabled?: boolean;
}) {
  const container = usePortalContainer();
  const [open, setOpen] = useState(false);
  const tipId = useId();
  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
  const shown = open && !disabled;
  // The open tooltip describes its trigger, so a screen reader announces it.
  return (
    <BaseTooltip open={shown} onOpenChange={(o) => setOpen(o && !disabled)}>
      <TooltipTrigger render={children as ReactElement} aria-describedby={shown ? tipId : undefined} />
      <TooltipPopup side={side} portalProps={{ container }} className="ui-tooltip" id={tipId} role="tooltip">{content}</TooltipPopup>
    </BaseTooltip>
  );
}

/* ── popover ──────────────────────────────────────────────────────────────── */

export const Popover = BasePopover;

/** `asChild`: the child element becomes the trigger. */
export function PopoverTrigger({ asChild, children, ...rest }: ComponentProps<typeof BasePopoverTrigger> & { asChild?: boolean }) {
  return asChild ? <BasePopoverTrigger render={children as ReactElement} {...rest} /> : <BasePopoverTrigger {...rest}>{children}</BasePopoverTrigger>;
}
export function PopoverClose({ asChild, children, ...rest }: ComponentProps<typeof BasePopoverClose> & { asChild?: boolean }) {
  return asChild ? <BasePopoverClose render={children as ReactElement} {...rest} /> : <BasePopoverClose {...rest}>{children}</BasePopoverClose>;
}
export function PopoverContent({ className, children, align = 'start', ...rest }: Omit<ComponentProps<typeof PopoverPopup>, 'className'> & { className?: string }) {
  const container = usePortalContainer();
  return (
    <PopoverPopup align={align} portalProps={{ container }} className={cx('ui-popover', className)} {...rest}>
      {children}
    </PopoverPopup>
  );
}

/* ── dialog ───────────────────────────────────────────────────────────────── */

export const Dialog = BaseDialog;

export function DialogTrigger({ asChild, children, ...rest }: ComponentProps<typeof BaseDialogTrigger> & { asChild?: boolean }) {
  return asChild ? <BaseDialogTrigger render={children as ReactElement} {...rest} /> : <BaseDialogTrigger {...rest}>{children}</BaseDialogTrigger>;
}
export function DialogClose({ asChild, children, ...rest }: ComponentProps<typeof BaseDialogClose> & { asChild?: boolean }) {
  return asChild ? <BaseDialogClose render={children as ReactElement} {...rest} /> : <BaseDialogClose {...rest}>{children}</BaseDialogClose>;
}

/** onOpenAutoFocus(event): calling event.preventDefault() keeps the default focus from running. */
type AutoFocusEvent = { preventDefault: () => void; defaultPrevented: boolean };
const autoFocus = (handler?: (e: AutoFocusEvent) => void) => handler && (() => {
  const e = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
  handler(e);
  return e.defaultPrevented ? false : true;
});

export function DialogContent({
  title, description, children, actions, className, onOpenAutoFocus, ...rest
}: Omit<ComponentProps<typeof DialogPopup>, 'title' | 'className'> & {
  title: ReactNode; description?: ReactNode; actions?: ReactNode; className?: string;
  onOpenAutoFocus?: (e: AutoFocusEvent) => void;
}) {
  const container = usePortalContainer();
  // The dialog: header, a scrolling panel for the body, and the footer bar with the actions on the right.
  return (
    <DialogPopup portalProps={{ container }} className={cx('ui-dialog', className)} initialFocus={autoFocus(onOpenAutoFocus)} {...rest}>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        {description ? <DialogDescription>{description}</DialogDescription> : null}
      </DialogHeader>
      {children && <DialogPanel>{children}</DialogPanel>}
      {actions && <DialogFooter>{actions}</DialogFooter>}
    </DialogPopup>
  );
}

/* ── alert dialog: a destructive or irreversible confirm ──────────────────── */

export const AlertDialog = BaseAlertDialog;
export function AlertDialogTrigger({ asChild, children, ...rest }: ComponentProps<typeof BaseAlertDialogTrigger> & { asChild?: boolean }) {
  return asChild ? <BaseAlertDialogTrigger render={children as ReactElement} {...rest} /> : <BaseAlertDialogTrigger {...rest}>{children}</BaseAlertDialogTrigger>;
}

/**
 * Focus lands on Cancel, so Enter never destroys by accident. Clicking the scrim does not close it;
 * Escape and Cancel do. Name the object and the consequence in the title and description.
 */
export function AlertDialogContent({
  title, description, confirm, cancel = 'Cancel', onConfirm, busy,
}: {
  title: ReactNode;
  description: ReactNode;
  confirm: ReactNode;
  cancel?: ReactNode;
  onConfirm: () => void;
  busy?: boolean;
}) {
  const container = usePortalContainer();
  const cancelRef = useRef<HTMLButtonElement>(null);
  return (
    <AlertDialogPopup portalProps={{ container }} className="ui-dialog" initialFocus={cancelRef}>
      <AlertDialogHeader>
        <AlertDialogTitle>{title}</AlertDialogTitle>
        <AlertDialogDescription>{description}</AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogClose render={<Button ref={cancelRef} variant="ghost" />}>{cancel}</AlertDialogClose>
        <Button variant="danger" loading={busy} onClick={e => { e.preventDefault(); onConfirm(); }}>{confirm}</Button>
      </AlertDialogFooter>
    </AlertDialogPopup>
  );
}
