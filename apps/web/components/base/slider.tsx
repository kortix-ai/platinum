"use client";

import { Slider as SliderPrimitive } from "@base-ui/react/slider";
import * as React from "react";
import { cn } from "@/lib/utils";

export function Slider({
  className,
  getAriaLabel,
  getAriaValueText,
  children,
  defaultValue,
  value,
  min = 0,
  max = 100,
  ...props
}: SliderPrimitive.Root.Props &
  Pick<SliderPrimitive.Thumb.Props, "getAriaLabel" | "getAriaValueText">): React.ReactElement {
  const _values = React.useMemo(() => {
    if (value !== undefined) {
      return Array.isArray(value) ? value : [value];
    }
    if (defaultValue !== undefined) {
      return Array.isArray(defaultValue) ? defaultValue : [defaultValue];
    }
    return [min];
  }, [value, defaultValue, min]);

  return (
    <SliderPrimitive.Root
      className={cn("data-[orientation=horizontal]:w-full", className)}
      defaultValue={defaultValue}
      max={max}
      min={min}
      thumbAlignment="edge"
      value={value}
      {...props}
    >
      {children}
      <SliderPrimitive.Control
        className="flex cursor-pointer touch-none select-none items-center data-[orientation=horizontal]:h-[40px] data-disabled:cursor-not-allowed data-[orientation=vertical]:h-full data-[orientation=vertical]:min-h-[176px] data-[orientation=horizontal]:w-full data-[orientation=horizontal]:min-w-[176px] data-[orientation=vertical]:flex-col data-disabled:opacity-42"
        data-slot="slider-control"
      >
        <SliderPrimitive.Track
          className="relative grow select-none before:absolute before:bg-input data-[orientation=horizontal]:h-[2px] data-[orientation=vertical]:h-full data-[orientation=horizontal]:w-full data-[orientation=vertical]:w-[2px] data-[orientation=horizontal]:before:inset-x-0 data-[orientation=horizontal]:before:h-[2px] data-[orientation=vertical]:before:inset-y-0 data-[orientation=vertical]:before:w-[2px]"
          data-slot="slider-track"
        >
          <SliderPrimitive.Indicator
            className="select-none bg-primary"
            data-slot="slider-indicator"
          />
          {Array.from({ length: _values.length }, (_, index) => (
            <SliderPrimitive.Thumb
              className="block size-[14px] shrink-0 select-none border-2 border-background bg-primary outline-none focus-within-ring"
              data-slot="slider-thumb"
              getAriaLabel={getAriaLabel}
              getAriaValueText={getAriaValueText}
              index={index}
              key={String(index)}
            />
          ))}
        </SliderPrimitive.Track>
      </SliderPrimitive.Control>
    </SliderPrimitive.Root>
  );
}

export function SliderValue({
  className,
  ...props
}: SliderPrimitive.Value.Props): React.ReactElement {
  return (
    <SliderPrimitive.Value
      className={cn("font-[family-name:var(--ui-mono,var(--font-mono))] text-[13px]/[20px] text-primary tabular-nums", className)}
      data-slot="slider-value"
      {...props}
    />
  );
}

export { SliderPrimitive };
