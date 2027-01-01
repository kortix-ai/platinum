// One framed control: addons (a unit, a domain, an icon) on either side of a borderless input. The frame takes the
// focus ring and the invalid edge, so the addons read as part of the control.
"use client";

import type * as React from "react";
import { cn } from "@/lib/utils";
import { Input, type InputProps } from "@/components/base/input";

export function InputGroup({ className, ...props }: React.ComponentProps<"div">): React.ReactElement {
  return (
    <div
      className={cn(
        "box-border flex h-[36px] w-full min-w-0 items-stretch border border-input bg-background text-primary",
        "transition-[border-color,background-color] duration-120 ease-[cubic-bezier(.2,.7,.2,1)]",
        "pointer-fine:hover:not-focus-within:not-data-disabled:border-(--ui-ctl-hover)",
        "focus-within:border-(--ui-accent) focus-within:[box-shadow:0_0_0_3px_var(--ui-ring)]",
        "data-invalid:border-destructive data-invalid:focus-within:border-destructive",
        "data-disabled:cursor-not-allowed data-disabled:opacity-42",
        "forced-colors:focus-within:outline-2 forced-colors:focus-within:outline-offset-2 forced-colors:focus-within:outline-[Highlight]",
        className,
      )}
      data-slot="input-group"
      role="group"
      {...props}
    />
  );
}

/** An addon cell: Obel Mono 13px muted on the surface, a hairline between it and the input. */
export const inputGroupAddonClassName = [
  "inline-flex shrink-0 items-center whitespace-nowrap bg-card px-[12px] text-muted-foreground",
  "font-[family-name:var(--ui-mono,var(--font-mono))] text-[13px] [&_svg]:size-[16px]",
  "first:border-r first:border-border last:border-l last:border-border",
].join(" ");

export function InputGroupAddon({ className, ...props }: React.ComponentProps<"span">): React.ReactElement {
  return (
    <span
      className={cn(inputGroupAddonClassName, className)}
      data-slot="input-group-addon"
      {...props}
    />
  );
}

/** The input inside the frame: no border, no ring of its own. */
export function InputGroupInput({ className, ...props }: InputProps): React.ReactElement {
  return (
    <Input
      className={cn("h-full flex-1 border-0 bg-transparent focus:[box-shadow:none] read-only:bg-transparent", className)}
      {...props}
    />
  );
}
