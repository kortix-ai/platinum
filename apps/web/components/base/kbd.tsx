// A key cap: Obel Mono 11px on the surface, an edge border and a hairline underside. One key per <kbd>.
import type * as React from "react";
import { cn } from "@/lib/utils";

export function Kbd({ className, ...props }: React.ComponentProps<"kbd">): React.ReactElement {
  return (
    <kbd
      className={cn(
        "box-border inline-flex h-[20px] min-w-[20px] items-center justify-center whitespace-nowrap border border-(--ui-edge) bg-card px-[5px] align-middle",
        "font-[family-name:var(--ui-mono,var(--font-mono))] font-medium text-[11px] text-foreground tabular-nums leading-none",
        "[box-shadow:inset_0_-1px_0_var(--ui-hair)] [&_svg:not([class*='size-'])]:size-[12px]",
        className,
      )}
      data-slot="kbd"
      {...props}
    />
  );
}

/** A chord: several keys in one <kbd>. */
export function KbdGroup({ className, ...props }: React.ComponentProps<"kbd">): React.ReactElement {
  return (
    <kbd className={cn("inline-flex items-center gap-[2px] align-middle", className)} data-slot="kbd-group" {...props} />
  );
}
