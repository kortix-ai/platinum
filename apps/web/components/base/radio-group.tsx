// A 16px square box with a 6px square dot: never a circle.
"use client";

import { Radio as RadioPrimitive } from "@base-ui/react/radio";
import { RadioGroup as RadioGroupPrimitive } from "@base-ui/react/radio-group";
import type React from "react";
import { cn } from "@/lib/utils";

export function RadioGroup({ className, ...props }: RadioGroupPrimitive.Props): React.ReactElement {
  return <RadioGroupPrimitive className={cn("flex flex-col gap-[12px]", className)} data-slot="radio-group" {...props} />;
}

export function Radio({ className, ...props }: RadioPrimitive.Root.Props): React.ReactElement {
  return (
    <RadioPrimitive.Root
      className={cn(
        "relative inline-flex size-[16px] shrink-0 cursor-pointer items-center justify-center border border-input bg-background outline-none",
        "transition-[background-color,border-color] duration-160 ease-[cubic-bezier(.2,.7,.2,1)]",
        "data-checked:border-(--ui-accent) data-checked:bg-(--ui-accent) aria-invalid:border-destructive data-disabled:cursor-not-allowed focus-ring",
        "pointer-fine:in-[label:hover]:not-data-checked:not-data-disabled:border-primary",
        className,
      )}
      data-slot="radio"
      {...props}
    >
      <RadioPrimitive.Indicator className="size-[6px] bg-background data-unchecked:hidden" data-slot="radio-indicator" />
    </RadioPrimitive.Root>
  );
}

export { RadioGroupPrimitive, RadioPrimitive, Radio as RadioGroupItem };
