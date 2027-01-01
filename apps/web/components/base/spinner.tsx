// The loader is three square cells, one brighter in turn (the same as components/ui Loader): never a spinning ring.
import type React from "react";
import { cn } from "@/lib/utils";

const CELL = "size-[5px] bg-current opacity-28 animate-[base-step_900ms_steps(1,end)_infinite] motion-reduce:[animation-duration:1500ms]";

export function Spinner({
  className,
  ...props
}: React.ComponentProps<"span">): React.ReactElement {
  return (
    <span
      aria-label="Loading"
      className={cn("inline-flex items-center gap-[3px] align-middle", className)}
      data-slot="spinner"
      role="status"
      {...props}
    >
      <span className={CELL} />
      <span className={cn(CELL, "[animation-delay:300ms]")} />
      <span className={cn(CELL, "[animation-delay:600ms]")} />
    </span>
  );
}
