// The one button. Platinum's look: Obel Mono 13px, 40px tall (32px small), square, flat, the input focus ring on
// keyboard focus. Pressing never moves or scales it. Variants are Platinum's names; the library's own names map onto them so the other
// components in this folder (dialog close, pagination, sidebar…) keep working.
"use client";

import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { cn } from "@/lib/utils";
import { Spinner } from "@/components/base/spinner";

// Enabled: neither disabled nor busy. Hover only styles an enabled, unfocused button (focus keeps its ring).
const HOVER = "hover:not-disabled:not-aria-disabled:not-focus-visible";

const PRIMARY = `border-primary bg-primary text-primary-foreground ${HOVER}:border-foreground ${HOVER}:bg-foreground`;
// The page's one create action ("New sandbox", "New volume"…): the Platinum accent, its hover a step toward the text colour.
const ACCENT = `border-(--ui-accent) bg-(--ui-accent) text-(--ui-on-accent) ${HOVER}:border-[color-mix(in_srgb,var(--ui-accent)_86%,var(--ui-head))] ${HOVER}:bg-[color-mix(in_srgb,var(--ui-accent)_86%,var(--ui-head))]`;
const SECONDARY = `border-input bg-transparent text-primary ${HOVER}:border-primary ${HOVER}:bg-accent`;
const GHOST = `border-transparent bg-transparent text-foreground ${HOVER}:bg-accent ${HOVER}:text-primary`;
const TEXT =
  "border-transparent bg-transparent text-primary underline decoration-1 decoration-input underline-offset-4 hover:not-disabled:not-aria-disabled:decoration-primary";
const DANGER = `border-destructive bg-destructive text-primary-foreground ${HOVER}:bg-[color-mix(in_srgb,var(--ui-danger)_86%,var(--ui-head))]`;
const DANGER_GHOST = `border-transparent bg-transparent text-destructive ${HOVER}:bg-[color-mix(in_srgb,var(--ui-danger)_12%,transparent)]`;
const DANGER_OUTLINE = `border-input bg-transparent text-destructive ${HOVER}:border-destructive ${HOVER}:bg-accent`;

export const buttonVariants = cva(
  [
    "relative inline-flex shrink-0 cursor-pointer select-none items-center justify-center whitespace-nowrap border",
    "font-medium font-[family-name:var(--ui-mono,var(--font-mono))] leading-[20px] tabular-nums no-underline outline-none",
    "transition-[background-color,border-color,box-shadow,color,text-decoration-color] duration-120 ease-[cubic-bezier(.2,.7,.2,1)]",
    "disabled:cursor-not-allowed disabled:opacity-42 aria-disabled:cursor-not-allowed aria-disabled:opacity-42",
    "data-loading:cursor-progress data-loading:opacity-100",
    "pointer-coarse:after:absolute pointer-coarse:after:size-full pointer-coarse:after:min-h-[44px] pointer-coarse:after:min-w-[44px]",
    "[&_svg]:pointer-events-none [&_svg]:shrink-0",
    "focus-ring",
  ].join(" "),
  {
    defaultVariants: { size: "md", variant: "secondary" },
    variants: {
      size: {
        xs: "h-[28px] gap-[4px] px-[8px] text-[12px] [&_svg:not([class*='size-'])]:size-[14px]",
        sm: "h-[32px] gap-[6px] px-[12px] text-[12px] [&_svg:not([class*='size-'])]:size-[14px]",
        md: "h-[36px] gap-[8px] px-[14px] text-[13px] [&_svg:not([class*='size-'])]:size-[16px]",
        lg: "h-[40px] gap-[8px] px-[16px] text-[14px] [&_svg:not([class*='size-'])]:size-[16px]",
        xl: "h-[44px] gap-[8px] px-[20px] text-[14px] [&_svg:not([class*='size-'])]:size-[20px]",
        "icon-xs": "size-[28px] p-0 [&_svg:not([class*='size-'])]:size-[14px]",
        "icon-sm": "size-[32px] p-0 [&_svg:not([class*='size-'])]:size-[14px]",
        icon: "size-[36px] p-0 [&_svg:not([class*='size-'])]:size-[16px]",
        "icon-lg": "size-[40px] p-0 [&_svg:not([class*='size-'])]:size-[16px]",
        "icon-xl": "size-[44px] p-0 [&_svg:not([class*='size-'])]:size-[20px]",
        // the library's name for the standard size
        default: "h-[36px] gap-[8px] px-[14px] text-[13px] [&_svg:not([class*='size-'])]:size-[16px]",
      },
      variant: {
        primary: PRIMARY,
        accent: ACCENT,
        secondary: SECONDARY,
        ghost: GHOST,
        text: TEXT,
        danger: DANGER,
        "danger-outline": DANGER_OUTLINE,
        "danger-ghost": DANGER_GHOST,
        // the library's own names
        default: PRIMARY,
        outline: SECONDARY,
        link: TEXT,
        destructive: DANGER,
        "destructive-outline": DANGER_OUTLINE,
      },
    },
  },
);

export type ButtonVariant = NonNullable<VariantProps<typeof buttonVariants>["variant"]>;
export type ButtonSize = NonNullable<VariantProps<typeof buttonVariants>["size"]>;

export interface ButtonProps extends useRender.ComponentProps<"button"> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Shows the loader and keeps the label (an icon-only button shows the loader instead of its icon). Clicks are
   *  ignored, but the button stays in the tab order: aria-disabled, never disabled. */
  loading?: boolean;
}

export function Button({
  className,
  variant,
  size,
  render,
  children,
  loading = false,
  disabled,
  onClick,
  ...props
}: ButtonProps): React.ReactElement {
  const iconOnly = typeof size === "string" && size.startsWith("icon");
  const defaultProps = {
    children: (
      <>
        {loading && <Spinner aria-hidden="true" aria-label={undefined} data-slot="button-loading-indicator" role={undefined} />}
        {iconOnly && loading ? null : children}
      </>
    ),
    className: cn(buttonVariants({ className, size, variant })),
    "aria-busy": loading || undefined,
    "aria-disabled": loading || undefined,
    "data-loading": loading ? "" : undefined,
    "data-slot": "button",
    disabled,
    onClick: (e: React.MouseEvent<HTMLButtonElement>) => {
      if (loading) { e.preventDefault(); return; }
      onClick?.(e);
    },
    type: render ? undefined : ("button" as const),
  };

  return useRender({
    defaultTagName: "button",
    props: mergeProps<"button">(defaultProps, props),
    render,
  });
}
