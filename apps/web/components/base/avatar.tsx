// A square tile: initials in Obel Mono on the raised fill with a hairline inside edge, or the image over it.
"use client";

import { Avatar as AvatarPrimitive } from "@base-ui/react/avatar";
import type React from "react";
import { cn } from "@/lib/utils";

export function Avatar({ className, ...props }: AvatarPrimitive.Root.Props): React.ReactElement {
  return (
    <AvatarPrimitive.Root
      className={cn(
        "relative inline-flex size-(--avatar-size,32px) shrink-0 select-none items-center justify-center overflow-hidden align-middle",
        "bg-muted text-primary font-[family-name:var(--ui-mono,var(--font-mono))] font-medium tracking-[.02em] leading-none",
        "[box-shadow:inset_0_0_0_1px_var(--ui-hair)]",
        className,
      )}
      data-slot="avatar"
      {...props}
    />
  );
}

export function AvatarImage({ className, ...props }: AvatarPrimitive.Image.Props): React.ReactElement {
  return (
    <AvatarPrimitive.Image
      className={cn("absolute inset-0 z-1 block size-full object-cover", className)}
      data-slot="avatar-image"
      {...props}
    />
  );
}

export function AvatarFallback({ className, ...props }: AvatarPrimitive.Fallback.Props): React.ReactElement {
  return (
    <AvatarPrimitive.Fallback
      className={cn("flex size-full items-center justify-center", className)}
      data-slot="avatar-fallback"
      {...props}
    />
  );
}

/** Overlapping tiles: each one after the first moves 6px under its neighbour, ringed in the page colour. */
export function AvatarGroup({ className, ...props }: React.ComponentProps<"div">): React.ReactElement {
  return (
    <div
      className={cn("inline-flex items-center *:outline-2 *:outline-background *:outline-solid *:not-first:-ml-[6px]", className)}
      data-slot="avatar-group"
      {...props}
    />
  );
}

export { AvatarPrimitive };
