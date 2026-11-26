// A 32x18 square track; the 12px thumb slides 14px and turns page-coloured on the accent when on.
"use client";

import { Switch as SwitchPrimitive } from "@base-ui/react/switch";
import type React from "react";
import { cn } from "@/lib/utils";

export function Switch({ className, ...props }: SwitchPrimitive.Root.Props): React.ReactElement {
  return (
    <SwitchPrimitive.Root
      className={cn(
        "relative inline-flex h-[18px] w-[32px] shrink-0 cursor-pointer border border-input bg-background outline-none",
        "transition-[background-color,border-color] duration-160 ease-[cubic-bezier(.2,.7,.2,1)]",
        "data-checked:border-(--ui-accent) data-checked:bg-(--ui-accent) data-disabled:cursor-not-allowed focus-ring",
        className,
      )}
      data-slot="switch"
      {...props}
    >
      <SwitchPrimitive.Thumb
        className="pointer-events-none absolute top-[2px] left-[2px] size-[12px] bg-muted-foreground transition-[translate,background-color] duration-160 ease-[cubic-bezier(.2,.7,.2,1)] data-checked:translate-x-[14px] data-checked:bg-background motion-reduce:transition-[background-color]"
        data-slot="switch-thumb"
      />
    </SwitchPrimitive.Root>
  );
}

export { SwitchPrimitive };
