'use client';

// Tabs, tooltip, popover, dialog and alert dialog on Radix: focus trap and return, Escape, scroll lock,
// roving focus in the tab list, aria wiring. Layers enter in 220ms and leave in 140ms (ui.css .ui-motion).

import * as AD from '@radix-ui/react-alert-dialog';
import * as D from '@radix-ui/react-dialog';
import * as P from '@radix-ui/react-popover';
import * as T from '@radix-ui/react-tabs';
import * as TT from '@radix-ui/react-tooltip';
import { X } from '@phosphor-icons/react';
import { useEffect, useState, type ComponentProps, type ReactNode } from 'react';
import { Button } from './button';
import { cx } from './cx';
import { usePortalContainer } from './portal';

/* ── tabs ─────────────────────────────────────────────────────────────────── */

export const Tabs = T.Root;
export const TabsList = ({ className, ...rest }: ComponentProps<typeof T.List>) =>
  <T.List className={cx('ui-tabs-list', className)} {...rest} />;
export const Tab = ({ className, ...rest }: ComponentProps<typeof T.Trigger>) =>
  <T.Trigger className={cx('ui-tab', className)} {...rest} />;
export const TabPanel = ({ className, ...rest }: ComponentProps<typeof T.Content>) =>
  <T.Content className={cx('ui-tab-panel', className)} {...rest} />;

/* ── tooltip ──────────────────────────────────────────────────────────────── */

/** Mount once near the root: the first tooltip waits 400ms, its neighbours open at once. */
export const TooltipProvider = ({ children }: { children: ReactNode }) =>
  <TT.Provider delayDuration={400} skipDelayDuration={300}>{children}</TT.Provider>;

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
  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
  return (
    // While disabled, a request to open is dropped instead of stored: Radix does not send the matching close while the
    // controlled `open` is already false, so a stored open would surface later with focus elsewhere.
    <TT.Root open={open && !disabled} onOpenChange={(o) => setOpen(o && !disabled)}>
      <TT.Trigger asChild>{children}</TT.Trigger>
      <TT.Portal container={container}>
        <TT.Content side={side} sideOffset={6} collisionPadding={8} className="ui-tooltip ui-motion">{content}</TT.Content>
      </TT.Portal>
    </TT.Root>
  );
}

/* ── popover ──────────────────────────────────────────────────────────────── */

export const Popover = P.Root;
export const PopoverTrigger = P.Trigger;
export const PopoverClose = P.Close;
export function PopoverContent({ className, children, align = 'start', ...rest }: ComponentProps<typeof P.Content>) {
  const container = usePortalContainer();
  return (
    <P.Portal container={container}>
      <P.Content align={align} sideOffset={6} collisionPadding={8} className={cx('ui-layer ui-popover ui-motion', className)} {...rest}>
        {children}
      </P.Content>
    </P.Portal>
  );
}

/* ── dialog ───────────────────────────────────────────────────────────────── */

export const Dialog = D.Root;
export const DialogTrigger = D.Trigger;
export const DialogClose = D.Close;

export function DialogContent({
  title, description, children, actions, className, ...rest
}: Omit<ComponentProps<typeof D.Content>, 'title'> & { title: ReactNode; description?: ReactNode; actions?: ReactNode }) {
  const container = usePortalContainer();
  return (
    <D.Portal container={container}>
      <D.Overlay className="ui-scrim" />
      <D.Content className={cx('ui-layer ui-dialog ui-motion', className)} {...(description ? {} : { 'aria-describedby': undefined })} {...rest}>
        <D.Title className="ui-dialog-title">{title}</D.Title>
        {description ? <D.Description className="ui-dialog-desc">{description}</D.Description> : null}
        {children}
        {actions && <div className="ui-dialog-actions">{actions}</div>}
        <D.Close asChild>
          <Button variant="ghost" size="sm" icon aria-label="Close" className="ui-dialog-close"><X strokeWidth={1.5} /></Button>
        </D.Close>
      </D.Content>
    </D.Portal>
  );
}

/* ── alert dialog: a destructive or irreversible confirm ──────────────────── */

export const AlertDialog = AD.Root;
export const AlertDialogTrigger = AD.Trigger;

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
  return (
    <AD.Portal container={container}>
      <AD.Overlay className="ui-scrim" />
      <AD.Content className="ui-layer ui-dialog ui-motion">
        <AD.Title className="ui-dialog-title">{title}</AD.Title>
        <AD.Description className="ui-dialog-desc">{description}</AD.Description>
        <div className="ui-dialog-actions">
          <AD.Cancel asChild><Button variant="secondary">{cancel}</Button></AD.Cancel>
          <AD.Action asChild>
            <Button variant="danger" loading={busy} onClick={e => { e.preventDefault(); onConfirm(); }}>{confirm}</Button>
          </AD.Action>
        </div>
      </AD.Content>
    </AD.Portal>
  );
}
