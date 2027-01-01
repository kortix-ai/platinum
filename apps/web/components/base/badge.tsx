"use client";

import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import { cva, type VariantProps } from "class-variance-authority";
import type React from "react";
import { cn } from "@/lib/utils";

// Platinum's badge: Obel Mono 11px caps, 22px tall, square. Neutral is a raised fill; a tone is a 9% tint with tone ink
// (outline: a 55% tone border). the library's tone names map onto the tones.
const TONE_FILL = "bg-[color-mix(in_srgb,var(--tone)_9%,transparent)] text-(--tone)";
export const badgeVariants = cva(
  [
    "relative inline-flex shrink-0 items-center gap-[6px] whitespace-nowrap border border-transparent outline-none",
    "font-[family-name:var(--ui-mono,var(--font-mono))] font-medium uppercase tracking-[.06em] tabular-nums",
    "[&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-[12px]",
    "[button&,a&]:cursor-pointer focus-ring",
  ].join(" "),
  {
    defaultVariants: { size: "default", variant: "default" },
    variants: {
      size: {
        default: "h-[22px] px-[8px] text-[11px]/[16px]",
        sm: "h-[18px] px-[6px] text-[10px]/[14px]",
        lg: "h-[26px] px-[10px] text-[12px]/[16px]",
      },
      variant: {
        default: "bg-muted text-foreground",
        secondary: "bg-muted text-foreground",
        outline: "border-input bg-transparent text-foreground",
        success: `[--tone:var(--ui-ok)] ${TONE_FILL}`,
        warning: `[--tone:var(--ui-warn)] ${TONE_FILL}`,
        info: `[--tone:var(--ui-info)] ${TONE_FILL}`,
        error: `[--tone:var(--ui-danger)] ${TONE_FILL}`,
        destructive: `[--tone:var(--ui-danger)] ${TONE_FILL}`,
        // Platinum: a tone set by the caller (data-tone / --tone), filled or outlined.
        tone: TONE_FILL,
        "tone-outline": "border-[color-mix(in_srgb,var(--tone)_55%,transparent)] bg-transparent text-(--tone)",
      },
    },
  },
);

export interface BadgeProps extends useRender.ComponentProps<"span"> {
  variant?: VariantProps<typeof badgeVariants>["variant"];
  size?: VariantProps<typeof badgeVariants>["size"];
}

export function Badge({
  className,
  variant,
  size,
  render,
  ...props
}: BadgeProps): React.ReactElement {
  const defaultProps = {
    className: cn(badgeVariants({ className, size, variant })),
    "data-slot": "badge",
  };

  return useRender({
    defaultTagName: "span",
    props: mergeProps<"span">(defaultProps, props),
    render,
  });
}
