// A 16px square box: accent fill with a page-coloured check when on, an 8x2 bar when indeterminate.
"use client";

import { Checkbox as CheckboxPrimitive } from "@base-ui/react/checkbox";
import { Check as CheckGlyph } from "@phosphor-icons/react";
import type React from "react";
import { cn } from "@/lib/utils";

export function Checkbox({ className, ...props }: CheckboxPrimitive.Root.Props): React.ReactElement {
  return (
    <CheckboxPrimitive.Root
      className={cn(
        "relative inline-flex size-[16px] shrink-0 cursor-pointer items-center justify-center border border-input bg-background text-background outline-none",
        "transition-[background-color,border-color] duration-160 ease-[cubic-bezier(.2,.7,.2,1)]",
        "data-checked:border-(--ui-accent) data-checked:bg-(--ui-accent) data-indeterminate:border-(--ui-accent) data-indeterminate:bg-(--ui-accent)",
        "aria-invalid:border-destructive data-disabled:cursor-not-allowed focus-ring",
        "pointer-fine:in-[label:hover]:not-data-checked:not-data-indeterminate:not-data-disabled:border-primary",
        className,
      )}
      data-slot="checkbox"
      {...props}
    >
      <CheckboxPrimitive.Indicator
        className="flex items-center justify-center data-unchecked:hidden"
        data-slot="checkbox-indicator"
        render={(props: React.ComponentProps<"span">, state: CheckboxPrimitive.Indicator.State) => (
          <span {...props}>
            {state.indeterminate ? <span className="block h-[2px] w-[8px] bg-current" /> : <CheckGlyph aria-hidden="true" className="size-[12px]" />}
          </span>
        )}
      />
    </CheckboxPrimitive.Root>
  );
}

export { CheckboxPrimitive };
