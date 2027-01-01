// Platinum's alert: square, no border, a 15% fill of the tone and its solid 16px glyph; title and body stay ink.
// Actions sit on the right, centred on the alert, at every width.
import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { cn } from "@/lib/utils";

const alertVariants = cva(
  [
    "relative grid w-full items-start gap-x-[10px] gap-y-0 px-[14px] py-[10px]",
    "bg-[color-mix(in_srgb,var(--alert)_15%,transparent)] text-primary",
    "font-[family-name:var(--ui-sans,var(--font-sans))] text-[14px]/[20px]",
    "has-data-[slot=alert-media]:grid-cols-[16px_minmax(0,1fr)]",
    "has-data-[slot=alert-action]:grid-cols-[minmax(0,1fr)_auto]",
    "has-data-[slot=alert-media]:has-data-[slot=alert-action]:grid-cols-[16px_minmax(0,1fr)_auto]",
    "[&_code]:font-[family-name:var(--ui-mono,var(--font-mono))] [&_code]:text-[13px] [&_code]:text-primary",
  ].join(" "),
  {
    defaultVariants: { variant: "default" },
    variants: {
      variant: {
        default: "[--alert:var(--ui-accent)]",
        info: "[--alert:var(--ui-info)]",
        success: "[--alert:var(--ui-ok)]",
        warning: "[--alert:var(--ui-orange)]",
        destructive: "[--alert:var(--ui-danger)]",
        // the library's name
        error: "[--alert:var(--ui-danger)]",
      },
    },
  },
);

export type AlertVariant = NonNullable<VariantProps<typeof alertVariants>["variant"]>;

export function Alert({
  className,
  variant,
  ...props
}: React.ComponentProps<"div"> & VariantProps<typeof alertVariants>): React.ReactElement {
  return (
    <div
      className={cn(alertVariants({ variant }), className)}
      data-slot="alert"
      data-variant={variant ?? "default"}
      role={variant === "destructive" || variant === "error" ? "alert" : "status"}
      {...props}
    />
  );
}

/** The glyph cell: 16px, 2px down so it centres on the first 20px line. */
export function AlertMedia({ className, ...props }: React.ComponentProps<"span">): React.ReactElement {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "row-span-2 mt-[2px] flex size-[16px] items-center justify-center text-(--alert) [&_svg]:size-[16px] [&_svg]:shrink-0",
        className,
      )}
      data-slot="alert-media"
      {...props}
    />
  );
}

export function AlertTitle({ className, ...props }: React.ComponentProps<"div">): React.ReactElement {
  return (
    <div
      className={cn("font-[550] text-primary [[data-slot=alert-media]~&]:col-start-2", className)}
      data-slot="alert-title"
      {...props}
    />
  );
}

export function AlertDescription({ className, ...props }: React.ComponentProps<"div">): React.ReactElement {
  return (
    <div
      className={cn(
        "text-pretty text-primary [[data-slot=alert-media]~&]:col-start-2",
        "[&_a]:text-inherit [&_a]:underline [&_a]:underline-offset-4 pointer-fine:[&_a:hover]:text-(--ui-accent)",
        className,
      )}
      data-slot="alert-description"
      {...props}
    />
  );
}

export function AlertAction({ className, ...props }: React.ComponentProps<"div">): React.ReactElement {
  return (
    <div
      className={cn("row-start-1 row-end-3 flex items-center gap-[8px] self-center col-[-2/-1]", className)}
      data-slot="alert-action"
      {...props}
    />
  );
}
