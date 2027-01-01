// The input itself, with no wrapper: className, ref and every attribute land on the <input> (InputGroup frames it).
// Obel Mono 13px, 40px tall (32px small), square; focus is the accent edge with the 3px halo, invalid is the red edge.
"use client";

import { Input as InputPrimitive } from "@base-ui/react/input";
import type * as React from "react";
import { cn } from "@/lib/utils";

export const inputClassName = [
  "box-border w-full min-w-0 border border-input bg-background px-[12px] text-primary outline-none",
  "font-[family-name:var(--ui-mono,var(--font-mono))] text-[13px]",
  "transition-[border-color,background-color] duration-120 ease-[cubic-bezier(.2,.7,.2,1)]",
  "placeholder:text-muted-foreground placeholder:opacity-100",
  "pointer-fine:hover:not-disabled:not-focus:border-(--ui-ctl-hover)",
  "focus:border-(--ui-accent) focus:[box-shadow:0_0_0_3px_var(--ui-ring)]",
  "aria-invalid:border-destructive aria-invalid:focus:border-destructive",
  "read-only:bg-card read-only:text-foreground",
  "disabled:cursor-not-allowed disabled:opacity-42",
  "forced-colors:focus:outline-2 forced-colors:focus:outline-offset-2 forced-colors:focus:outline-[Highlight]",
  "[&::-webkit-search-cancel-button]:appearance-none",
].join(" ");

export type InputProps = Omit<InputPrimitive.Props & React.RefAttributes<HTMLInputElement>, "size"> & {
  size?: "sm" | "default" | "lg" | number;
  /** A plain <input> (no field wiring), for a component that renders its own input into it (Combobox). */
  nativeInput?: boolean;
};

export function Input({ className, size = "default", nativeInput = false, style, ...props }: InputProps): React.ReactElement {
  const shared = {
    className: cn(inputClassName, size === "sm" ? "h-[32px]" : size === "lg" ? "h-[40px]" : "h-[36px]", className),
    "data-size": size,
    "data-slot": "input",
    size: typeof size === "number" ? size : undefined,
  };
  if (nativeInput) {
    return <input {...shared} style={typeof style === "function" ? undefined : style} {...(props as React.ComponentProps<"input">)} />;
  }
  return <InputPrimitive {...shared} style={style} {...props} />;
}

export { InputPrimitive };
