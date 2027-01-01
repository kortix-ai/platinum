"use client";

import { Toggle as TogglePrimitive } from "@base-ui/react/toggle";
import { cva, type VariantProps } from "class-variance-authority";
import type React from "react";
import { cn } from "@/lib/utils";

export const toggleVariants = cva(
  "relative inline-flex shrink-0 cursor-pointer select-none items-center justify-center gap-[8px] whitespace-nowrap border font-medium text-[16px]/[24px] text-foreground outline-none transition-shadow before:pointer-events-none before:absolute before:inset-[0px] pointer-coarse:after:absolute pointer-coarse:after:size-full pointer-coarse:after:min-h-[44px] pointer-coarse:after:min-w-[44px] hover:bg-accent disabled:pointer-events-none disabled:opacity-64 data-pressed:bg-input/64 data-pressed:text-accent-foreground sm:text-[14px]/[20px] [&_svg:not([class*='opacity-'])]:opacity-80 [&_svg:not([class*='size-'])]:size-[18px] sm:[&_svg:not([class*='size-'])]:size-[16px] [&_svg]:pointer-events-none [&_svg]:-mx-[2px] [&_svg]:shrink-0 focus-ring",
  {
    defaultVariants: {
      size: "default",
      variant: "default",
    },
    variants: {
      size: {
        default: "h-[36px] min-w-[36px] px-[calc(8px-1px)] sm:h-[32px] sm:min-w-[32px]",
        lg: "h-[40px] min-w-[40px] px-[calc(10px-1px)] sm:h-[36px] sm:min-w-[36px]",
        sm: "h-[32px] min-w-[32px] px-[calc(6px-1px)] sm:h-[28px] sm:min-w-[28px]",
      },
      variant: {
        default: "border-transparent",
        outline:
          "border-input bg-background bg-clip-padding",
      },
    },
  },
);

export function Toggle({
  className,
  variant,
  size,
  ...props
}: TogglePrimitive.Props &
  VariantProps<typeof toggleVariants>): React.ReactElement {
  return (
    <TogglePrimitive
      className={cn(toggleVariants({ className, size, variant }))}
      data-slot="toggle"
      {...props}
    />
  );
}

export { TogglePrimitive };
