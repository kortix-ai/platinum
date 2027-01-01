// The textarea itself, with no wrapper. Inter 14/21, 104px tall to start, resizes vertically.
"use client";

import type * as React from "react";
import { cn } from "@/lib/utils";

export type TextareaProps = React.ComponentProps<"textarea">;

export function Textarea({ className, ...props }: TextareaProps): React.ReactElement {
  return (
    <textarea
      className={cn(
        "box-border block min-h-[104px] w-full min-w-0 resize-y border border-input bg-background px-[12px] py-[10px] text-primary outline-none",
        "font-[family-name:var(--ui-sans,var(--font-sans))] text-[14px] leading-[21px]",
        "transition-[border-color,background-color] duration-120 ease-[cubic-bezier(.2,.7,.2,1)]",
        "placeholder:text-muted-foreground placeholder:opacity-100",
        "pointer-fine:hover:not-disabled:not-focus:border-(--ui-ctl-hover)",
        "focus:border-(--ui-accent) focus:[box-shadow:0_0_0_3px_var(--ui-ring)]",
        "aria-invalid:border-destructive aria-invalid:focus:border-destructive",
        "disabled:cursor-not-allowed disabled:opacity-42",
        "forced-colors:focus:outline-2 forced-colors:focus:outline-offset-2 forced-colors:focus:outline-[Highlight]",
        className,
      )}
      data-slot="textarea"
      {...props}
    />
  );
}
