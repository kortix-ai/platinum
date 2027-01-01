"use client";

import { Toast } from "@base-ui/react/toast";
import { Check as CheckIcon, ExclamationMark as ExclamationIcon, X as XIcon } from "@phosphor-icons/react";
import { WarningCircle as CircleAlertIcon, CheckCircle as CircleCheckIcon, Info as InfoIcon, Warning as TriangleAlertIcon } from "@phosphor-icons/react";
import type React from "react";
import { cn } from "@/lib/utils";
import { Spinner } from "@/components/base/spinner";
import { buttonVariants } from "@/components/base/button";

const TOAST_ICONS = {
  error: CircleAlertIcon,
  info: InfoIcon,
  loading: Spinner,
  success: CircleCheckIcon,
  warning: TriangleAlertIcon,
} as const;

type SwipeDirection = "up" | "down" | "left" | "right";

type ToastData = {
  rootProps?: Omit<
    React.ComponentProps<typeof Toast.Root>,
    "children" | "className" | "swipeDirection" | "toast"
  >;
  tooltipStyle?: boolean;
};

function getSwipeDirection(position: ToastPosition): SwipeDirection[] {
  const verticalDirection: SwipeDirection = position.startsWith("top")
    ? "up"
    : "down";

  if (position.includes("center")) {
    return [verticalDirection];
  }

  if (position.includes("left")) {
    return ["left", verticalDirection];
  }

  return ["right", verticalDirection];
}

function upsertReplayClassName(toast: {
  type?: string;
  updateKey?: number;
}): string | undefined {
  const k = toast.updateKey ?? 0;
  if (k <= 0) return undefined;
  const isEven = k % 2 === 0;
  if (toast.type === "error") {
    return isEven
      ? "animate-toast-error-even motion-reduce:animate-none"
      : "animate-toast-error-odd motion-reduce:animate-none";
  }
  return isEven
    ? "animate-toast-success-even motion-reduce:animate-none"
    : "animate-toast-success-odd motion-reduce:animate-none";
}

/** A 16px solid square in the status colour with its mark cut in the card's colour: check, cross, i, !. Never round. */
export function StatusTile({ type }: { type?: string }): React.ReactElement {
  const t = type ?? "info";
  if (t === "loading") return <Spinner aria-hidden="true" className="shrink-0" />;
  const tone =
    t === "success" ? "bg-(--ui-ok)" : t === "error" ? "bg-(--ui-danger)" : t === "warning" ? "bg-(--ui-orange)" : "bg-primary";
  return (
    <span aria-hidden="true" className={cn("flex size-[16px] shrink-0 items-center justify-center text-background", tone)}>
      {t === "success" ? <CheckIcon weight="bold" className="size-[11px]" />
        : t === "error" ? <XIcon weight="bold" className="size-[10px]" />
        : t === "warning" ? <ExclamationIcon weight="bold" className="size-[11px]" />
        : <span className="font-[family-name:var(--ui-sans,var(--font-sans))] text-[11px] font-bold leading-none">i</span>}
    </span>
  );
}

/* The toast card's parts, shared by the live toasts and the static preview (the design-system page). */
const TOAST_CARD = "box-border flex w-full items-start gap-[10px] py-[12px] pr-[10px] pl-[16px] bg-background text-foreground [box-shadow:var(--shadow-sm),0_0_0_1px_var(--shadow-ring-color)] font-[family-name:var(--ui-sans,var(--font-sans))]";
const TOAST_TITLE = "text-[12px]/[20px] font-medium text-primary";
const TOAST_DESC = "-mt-[4px] text-[12px]/[20px] text-muted-foreground";
const TOAST_ACTION = "h-[22px] px-[10px] text-[12px] text-(--ui-accent)";
const TOAST_CLOSE = "flex size-[20px] shrink-0 cursor-pointer items-center justify-center text-muted-foreground outline-none transition-colors pointer-fine:hover:text-primary focus-halo";

/** A toast drawn in place, not through the manager: for the design-system page. */
export function ToastPreview({ type = "info", title, description, action }: {
  type?: "success" | "error" | "warning" | "info" | "loading"; title: string; description?: string; action?: string;
}): React.ReactElement {
  return (
    <div className={cn(TOAST_CARD, "max-w-[356px]")} data-slot="toast-preview">
      <span className="flex h-[20px] w-[16px] shrink-0 items-center justify-center"><StatusTile type={type} /></span>
      <div className="flex min-w-0 grow flex-col gap-[6px]">
        <div className={TOAST_TITLE}>{title}</div>
        {description && <div className={TOAST_DESC}>{description}</div>}
        {action && <div className="-ml-[10px] flex"><button type="button" className={cn(buttonVariants({ size: "xs", variant: "ghost" }), TOAST_ACTION)}>{action}</button></div>}
      </div>
      <button type="button" aria-label={`Dismiss: ${title}`} className={TOAST_CLOSE}><XIcon aria-hidden="true" className="size-[12px]" /></button>
    </div>
  );
}

/** The toasts, stacked: the newest in front, older ones peeking 12px behind it and scaled down a step each. Hovering
 *  or focusing the stack fans it out into a list 12px apart; when one closes the rest glide into place (0.5s,
 *  ease-out). A toast slides in from the edge and leaves the way it came, or the way it was swiped. A repeat of the
 *  same message gives the toast a small pulse and its count. Reduced motion fades in place, no travel. Each card is
 *  the page colour on a soft ring shadow: a solid square status glyph, a 12px medium title and its muted detail, text
 *  actions, a small muted close. The timers pause on hover and focus; each toast is announced (errors at once);
 *  F6 moves focus to the region. */
function Toasts({
  position,
  portalProps,
}: {
  position: ToastPosition;
  portalProps?: React.ComponentProps<typeof Toast.Portal>;
}): React.ReactElement {
  const { toasts } = Toast.useToastManager();
  const swipeDirection = getSwipeDirection(position);
  return (
    <Toast.Portal data-slot="toast-portal" {...portalProps}>
      <Toast.Viewport
        className={cn(
          "fixed z-(--z-toast) mx-auto flex w-[calc(100%-var(--toast-inset)*2)] max-w-[356px] outline-none [--toast-inset:16px] sm:[--toast-inset:24px]",
          "data-[position*=top]:top-(--toast-inset) data-[position*=bottom]:bottom-(--toast-inset)",
          "data-[position*=left]:left-(--toast-inset) data-[position*=right]:right-(--toast-inset)",
          "data-[position*=center]:left-1/2 data-[position*=center]:-translate-x-1/2",
        )}
        data-position={position}
        data-slot="toast-viewport"
      >
        {toasts.map((toast) => {
          const count = (toast.data as { count?: number } | undefined)?.count ?? 1;
          return (
            <Toast.Root
              key={toast.id}
              className={cn(
                "ui-toast absolute z-[calc(9999-var(--toast-index))] h-(--toast-calc-height) w-full select-none outline-none focus-ring",
                "bg-[color-mix(in_srgb,var(--ui-page),var(--ui-head)_calc(3%*max(0,var(--toast-index,0))))] data-expanded:bg-background",
                "[box-shadow:var(--shadow-sm),0_0_0_1px_var(--shadow-ring-color)]",
                "[transition:transform_.5s_cubic-bezier(.22,1,.36,1),opacity_.5s,height_.15s,background-color_.5s]",
                "data-[position*=right]:right-0 data-[position*=right]:left-auto",
                "data-[position*=left]:right-auto data-[position*=left]:left-0",
                "data-[position*=center]:right-0 data-[position*=center]:left-0",
                "data-[position*=top]:top-0 data-[position*=top]:bottom-auto data-[position*=top]:origin-[50%_calc(50%-50%*min(var(--toast-index,0),1))]",
                "data-[position*=bottom]:top-auto data-[position*=bottom]:bottom-0 data-[position*=bottom]:origin-[50%_calc(50%+50%*min(var(--toast-index,0),1))]",
                // The gap between expanded toasts stays hoverable, so the stack does not collapse while the pointer crosses it.
                "after:absolute after:left-0 after:h-[calc(var(--toast-gap)+1px)] after:w-full",
                "data-[position*=top]:after:top-full data-[position*=bottom]:after:bottom-full",
                "[--toast-calc-height:var(--toast-frontmost-height,var(--toast-height))] [--toast-gap:12px] [--toast-peek:12px] [--toast-scale:calc(max(0,1-(var(--toast-index)*.1)))] [--toast-shrink:calc(1-var(--toast-scale))]",
                "data-[position*=top]:[--toast-calc-offset-y:calc(var(--toast-offset-y)+var(--toast-index)*var(--toast-gap)+var(--toast-swipe-movement-y))]",
                "data-[position*=bottom]:[--toast-calc-offset-y:calc(var(--toast-offset-y)*-1+var(--toast-index)*var(--toast-gap)*-1+var(--toast-swipe-movement-y))]",
                // Stacked.
                "data-[position*=top]:transform-[translateX(var(--toast-swipe-movement-x))_translateY(calc(var(--toast-swipe-movement-y)+(var(--toast-index)*var(--toast-peek))+(var(--toast-shrink)*var(--toast-calc-height))))_scale(var(--toast-scale))]",
                "data-[position*=bottom]:transform-[translateX(var(--toast-swipe-movement-x))_translateY(calc(var(--toast-swipe-movement-y)-(var(--toast-index)*var(--toast-peek))-(var(--toast-shrink)*var(--toast-calc-height))))_scale(var(--toast-scale))]",
                "data-limited:opacity-0",
                // Fanned out.
                "data-expanded:h-(--toast-height)",
                "data-position:data-expanded:transform-[translateX(var(--toast-swipe-movement-x))_translateY(var(--toast-calc-offset-y))]",
                // In and out.
                "motion-safe:data-[position*=top]:data-starting-style:transform-[translateY(calc(-100%-var(--toast-inset)))]",
                "motion-safe:data-[position*=bottom]:data-starting-style:transform-[translateY(calc(100%+var(--toast-inset)))]",
                "data-ending-style:opacity-0",
                "motion-reduce:data-starting-style:opacity-0 motion-reduce:[transition:opacity_.5s,height_.15s,background-color_.5s]",
                "motion-safe:data-[position*=top]:data-ending-style:not-data-limited:not-data-swipe-direction:transform-[translateY(calc(-100%-var(--toast-inset)))]",
                "motion-safe:data-[position*=bottom]:data-ending-style:not-data-limited:not-data-swipe-direction:transform-[translateY(calc(100%+var(--toast-inset)))]",
                "data-ending-style:data-[swipe-direction=left]:transform-[translateX(calc(var(--toast-swipe-movement-x)-100%-var(--toast-inset)))_translateY(var(--toast-calc-offset-y))]",
                "data-ending-style:data-[swipe-direction=right]:transform-[translateX(calc(var(--toast-swipe-movement-x)+100%+var(--toast-inset)))_translateY(var(--toast-calc-offset-y))]",
                "data-ending-style:data-[swipe-direction=up]:transform-[translateY(calc(var(--toast-swipe-movement-y)-100%-var(--toast-inset)))]",
                "data-ending-style:data-[swipe-direction=down]:transform-[translateY(calc(var(--toast-swipe-movement-y)+100%+var(--toast-inset)))]",
                upsertReplayClassName(toast),
              )}
              data-position={position}
              data-slot="toast"
              swipeDirection={swipeDirection}
              toast={toast}
            >
              <Toast.Content className={cn(
                "pointer-events-auto flex h-full items-start gap-[10px] overflow-hidden py-[12px] pr-[10px] pl-[16px] text-foreground",
                "font-[family-name:var(--ui-sans,var(--font-sans))] transition-opacity duration-250",
                "data-behind:not-data-expanded:pointer-events-none data-behind:opacity-0 data-expanded:opacity-100",
              )}>
                <span className="flex h-[20px] w-[16px] shrink-0 items-center justify-center"><StatusTile type={toast.type} /></span>
                <div className="flex min-w-0 grow flex-col gap-[6px]">
                  <div className={TOAST_TITLE}>
                    <Toast.Title className="inline" data-slot="toast-title" />
                    {count > 1 && <span className="ms-[6px] font-normal tabular-nums text-muted-foreground">×{count}<span className="sr-only"> occurrences</span></span>}
                  </div>
                  <Toast.Description className={cn(TOAST_DESC, "empty:hidden")} data-slot="toast-description" />
                  {toast.actionProps && (
                    <div className="-ml-[10px] flex items-center">
                      <Toast.Action className={cn(buttonVariants({ size: "xs", variant: "ghost" }), TOAST_ACTION)} data-slot="toast-action">
                        {toast.actionProps.children}
                      </Toast.Action>
                    </div>
                  )}
                </div>
                <button type="button" aria-label={`Dismiss: ${typeof toast.title === "string" ? toast.title : "notification"}`}
                  className={TOAST_CLOSE} onClick={() => toastManager.close(toast.id)}>
                  <XIcon aria-hidden="true" className="size-[12px]" />
                </button>
              </Toast.Content>
            </Toast.Root>
          );
        })}
      </Toast.Viewport>
    </Toast.Portal>
  );
}

function AnchoredToasts({
  portalProps,
}: {
  portalProps?: React.ComponentProps<typeof Toast.Portal>;
}): React.ReactElement {
  const { toasts } = Toast.useToastManager();

  return (
    <Toast.Portal data-slot="toast-portal-anchored" {...portalProps}>
      <Toast.Viewport
        className="outline-none"
        data-slot="toast-viewport-anchored"
      >
        {toasts.map((toast) => {
          const Icon = toast.type
            ? TOAST_ICONS[toast.type as keyof typeof TOAST_ICONS]
            : null;
          const toastData = toast.data as ToastData | undefined;
          const tooltipStyle = toastData?.tooltipStyle ?? false;
          const positionerProps = toast.positionerProps;

          if (!positionerProps?.anchor) {
            return null;
          }

          return (
            <Toast.Positioner
              key={toast.id}
              className="z-(--z-toast) max-w-[min(256px,var(--available-width))]"
              data-slot="toast-positioner"
              sideOffset={positionerProps.sideOffset ?? 4}
              toast={toast}
            >
              <Toast.Root
                className={cn(
                  "relative text-balance border bg-popover bg-clip-padding text-popover-foreground text-[12px]/[16px] transition-[scale,opacity] before:pointer-events-none before:absolute before:inset-[0px] data-ending-style:opacity-0 data-starting-style:opacity-0 motion-safe:data-ending-style:scale-98 motion-safe:data-starting-style:scale-98",
                  tooltipStyle
                    ? ""
                    : "",
                  upsertReplayClassName(toast),
                )}
                {...toastData?.rootProps}
                data-slot="toast-popup"
                toast={toast}
              >
                {tooltipStyle ? (
                  <Toast.Content className="pointer-events-auto px-[8px] py-[4px]">
                    <Toast.Title data-slot="toast-title" />
                  </Toast.Content>
                ) : (
                  <Toast.Content className="pointer-events-auto flex items-center justify-between gap-[6px] overflow-hidden px-[14px] py-[12px] text-[14px]/[20px]">
                    <div className="flex gap-[8px]">
                      {Icon && (
                        <div
                          className="[&>svg]:h-lh [&>svg]:w-[16px] [&_svg]:pointer-events-none [&_svg]:shrink-0"
                          data-slot="toast-icon"
                        >
                          <Icon className="in-data-[type=error]:text-destructive in-data-[type=info]:text-info in-data-[type=success]:text-success in-data-[type=warning]:text-warning in-data-[type=loading]:opacity-80" />
                        </div>
                      )}

                      <div className="flex flex-col gap-[2px]">
                        <Toast.Title
                          className="font-medium"
                          data-slot="toast-title"
                        />
                        <Toast.Description
                          className="text-muted-foreground"
                          data-slot="toast-description"
                        />
                      </div>
                    </div>
                    {toast.actionProps && (
                      <Toast.Action
                        className={buttonVariants({ size: "xs" })}
                        data-slot="toast-action"
                      >
                        {toast.actionProps.children}
                      </Toast.Action>
                    )}
                  </Toast.Content>
                )}
              </Toast.Root>
            </Toast.Positioner>
          );
        })}
      </Toast.Viewport>
    </Toast.Portal>
  );
}

export const toastManager: ReturnType<typeof Toast.createToastManager> =
  Toast.createToastManager();

export const anchoredToastManager: ReturnType<typeof Toast.createToastManager> =
  Toast.createToastManager();

export type ToastPosition =
  | "top-left"
  | "top-center"
  | "top-right"
  | "bottom-left"
  | "bottom-center"
  | "bottom-right";

export interface ToastProviderProps extends Toast.Provider.Props {
  position?: ToastPosition;
  portalProps?: React.ComponentProps<typeof Toast.Portal>;
}

export function ToastProvider({
  children,
  position = "bottom-right",
  portalProps,
  ...props
}: ToastProviderProps): React.ReactElement {
  return (
    <Toast.Provider toastManager={toastManager} {...props}>
      {children}
      <Toasts portalProps={portalProps} position={position} />
    </Toast.Provider>
  );
}

export interface AnchoredToastProviderProps extends Toast.Provider.Props {
  portalProps?: React.ComponentProps<typeof Toast.Portal>;
}

export function AnchoredToastProvider({
  children,
  portalProps,
  ...props
}: AnchoredToastProviderProps): React.ReactElement {
  return (
    <Toast.Provider toastManager={anchoredToastManager} {...props}>
      {children}
      <AnchoredToasts portalProps={portalProps} />
    </Toast.Provider>
  );
}

export { Toast as ToastPrimitive };
