// A row of segments in one 1px frame. The chosen segment is raised with a 2px accent underline; nothing slides.
// The semantics come from what the items render: radios (one tab stop, arrows move) or links (aria-current).
"use client";

import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import type * as React from "react";
import { cn } from "@/lib/utils";

const SEGMENT = [
  "relative inline-flex h-[34px] cursor-pointer select-none items-center gap-[6px] px-[14px] outline-none",
  "font-[family-name:var(--ui-mono,var(--font-mono))] text-[13px] tabular-nums text-muted-foreground",
  "not-first:border-l not-first:border-input [box-shadow:inset_0_-2px_0_transparent]",
  "transition-[background-color,color,box-shadow] duration-160 ease-[cubic-bezier(.2,.7,.2,1)]",
  "data-checked:bg-muted data-checked:text-primary data-checked:[box-shadow:inset_0_-2px_0_var(--ui-accent)]",
  "aria-[current=page]:bg-muted aria-[current=page]:text-primary aria-[current=page]:[box-shadow:inset_0_-2px_0_var(--ui-accent)]",
  "focus-visible:z-1 focus-visible:[box-shadow:0_0_0_1px_var(--ui-accent),0_0_0_4px_var(--ui-ring)]",
  "data-checked:focus-visible:[box-shadow:inset_0_-2px_0_var(--ui-accent),0_0_0_1px_var(--ui-accent),0_0_0_4px_var(--ui-ring)]",
  "data-disabled:cursor-not-allowed data-disabled:opacity-42",
  "pointer-fine:hover:not-data-checked:not-data-disabled:text-primary",
].join(" ");

// Kept for older callers of the segmented helpers.
export type SegmentedControlSize = "default" | "lg" | "sm";
export const segmentedControlItemSizeClassNames: Record<SegmentedControlSize, string> = {
  default: "h-[34px] px-[14px]",
  lg: "h-[40px] px-[16px]",
  sm: "h-[30px] px-[10px]",
};
export const segmentedControlItemLayoutClassName = "gap-[6px] [&_svg]:pointer-events-none [&_svg]:shrink-0";
export const segmentedControlIndicatorSurfaceClassName = " bg-muted";

export function SegmentedControl({ className, render, ...props }: useRender.ComponentProps<"div">): React.ReactElement {
  const defaultProps = {
    className: cn("inline-flex max-w-full border border-input", className),
    "data-slot": "segmented-control",
  };
  return useRender({ defaultTagName: "div", props: mergeProps<"div">(defaultProps, props), render });
}

export function SegmentedControlItem({ className, render, ...props }: useRender.ComponentProps<"button">): React.ReactElement {
  const defaultProps = {
    className: cn(SEGMENT, className),
    "data-slot": "segmented-control-item",
  };
  return useRender({ defaultTagName: "button", props: mergeProps<"button">(defaultProps, props), render });
}
