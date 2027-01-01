import type React from "react";
import { cn } from "@/lib/utils";

// Platinum's skeleton: a raised block that breathes (opacity, never a sweeping highlight). Hidden from assistive tech.
export function Skeleton({
  className,
  ...props
}: React.ComponentProps<"div">): React.ReactElement {
  return (
    <div
      aria-hidden="true"
      className={cn("block bg-muted animate-[base-pulse_1600ms_ease-in-out_infinite] motion-reduce:animate-none", className)}
      data-slot="skeleton"
      {...props}
    />
  );
}
