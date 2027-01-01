"use client";

import { OTPField as OTPFieldPrimitive } from "@base-ui/react/otp-field";
import type * as React from "react";
import { cn } from "@/lib/utils";
import { Separator } from "@/components/base/separator";

export function OTPField({
  className,
  size = "default",
  ...props
}: React.ComponentProps<typeof OTPFieldPrimitive.Root> & {
  size?: "default" | "lg";
}): React.ReactElement {
  return (
    <OTPFieldPrimitive.Root
      className={cn(
        "flex items-center gap-[8px] has-disabled:opacity-64",
        className,
      )}
      data-size={size}
      data-slot="otp-field"
      {...props}
    />
  );
}

export function OTPFieldInput({
  className,
  ...props
}: React.ComponentProps<typeof OTPFieldPrimitive.Input>): React.ReactElement {
  return (
    <OTPFieldPrimitive.Input
      className={cn(
        "relative in-[[data-slot=otp-field][data-size=lg]]:size-[40px] size-[36px] min-w-[0px] border border-input bg-background bg-clip-padding text-center in-[[data-slot=otp-field][data-size=lg]]:text-[18px]/[28px] text-[16px]/[24px] text-foreground in-[[data-slot=otp-field][data-size=lg]]:leading-[40px] leading-[36px] outline-none ring-ring/24 transition-shadow before:pointer-events-none before:absolute before:inset-[0px] focus-visible:z-10 focus-visible:border-ring aria-invalid:border-destructive/36 aria-invalid:focus-visible:border-destructive/64 sm:in-[[data-slot=otp-field][data-size=lg]]:size-[36px] sm:size-[32px] sm:in-[[data-slot=otp-field][data-size=lg]]:text-[16px]/[24px] sm:text-[14px]/[20px] sm:in-[[data-slot=otp-field][data-size=lg]]:leading-[36px] sm:leading-[32px] focus-ring",
        className,
      )}
      data-slot="otp-field-input"
      spellCheck={false}
      {...props}
    />
  );
}

export function OTPFieldSeparator({
  className,
  ...props
}: React.ComponentProps<typeof Separator>): React.ReactElement {
  return (
    <OTPFieldPrimitive.Separator
      render={
        <Separator
          className={cn(
            " bg-input data-[orientation=horizontal]:h-[2px] data-[orientation=horizontal]:w-[12px]",
            className,
          )}
          orientation="horizontal"
          {...props}
        />
      }
    />
  );
}

export { OTPFieldPrimitive };
