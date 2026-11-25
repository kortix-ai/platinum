// A 32x18 square track; the 12px thumb sits centred in a 2px inset on every side (flex, not absolute offsets, so
// the top and bottom gaps are equal at any zoom), slides 14px and turns page-coloured on the accent when on.
"use client";

import { Switch as SwitchPrimitive } from "@base-ui/react/switch";
import type React from "react";
import { cn } from "@/lib/utils";

export function Switch({ className, ...props }: SwitchPrimitive.Root.Props): React.ReactElement {
  return (
    <SwitchPrimitive.Root
      className={cn(
        "relative inline-flex h-[18px] w-[32px] shrink-0 items-center p-[2px] cursor-pointer border border-input bg-background outline-none align-middle",
        "transition-[background-color,border-color] duration-160 ease-[cubic-bezier(.2,.7,.2,1)]",
        "data-checked:border-(--ui-accent) data-checked:bg-(--ui-accent) data-disabled:cursor-not-allowed focus-ring",
        className,
      )}
      data-slot="switch"
      {...props}
    >
      <SwitchPrimitive.Thumb
        className="pointer-events-none block size-[12px] shrink-0 bg-muted-foreground transition-[translate,background-color] duration-160 ease-[cubic-bezier(.2,.7,.2,1)] data-checked:translate-x-[14px] data-checked:bg-background motion-reduce:transition-[background-color]"
        data-slot="switch-thumb"
      />
    </SwitchPrimitive.Root>
  );
}

export { SwitchPrimitive };
