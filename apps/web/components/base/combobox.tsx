"use client";
import { Check as CheckGlyph } from "@phosphor-icons/react";

import { Combobox as ComboboxPrimitive } from "@base-ui/react/combobox";
import { CaretUpDown as ChevronsUpDownIcon, X as XIcon } from "@phosphor-icons/react";
import * as React from "react";
import { cn } from "@/lib/utils";
import { Input } from "@/components/base/input";
import { ScrollArea } from "@/components/base/scroll-area";

export const ComboboxContext: React.Context<{
  chipsRef: React.RefObject<Element | null> | null;
  multiple: boolean;
}> = React.createContext<{
  chipsRef: React.RefObject<Element | null> | null;
  multiple: boolean;
}>({
  chipsRef: null,
  multiple: false,
});

export function Combobox<
  Value,
  Multiple extends boolean | undefined = false,
  Item = Value,
>(
  props: ComboboxPrimitive.Root.Props<Value, Multiple, Item>,
): React.ReactElement {
  const chipsRef = React.useRef<Element | null>(null);
  return (
    <ComboboxContext.Provider value={{ chipsRef, multiple: !!props.multiple }}>
      <ComboboxPrimitive.Root {...props} />
    </ComboboxContext.Provider>
  );
}

export function ComboboxChipsInput({
  className,
  size,
  ...props
}: Omit<ComboboxPrimitive.Input.Props, "size"> & {
  size?: "sm" | "default" | "lg" | number;
  ref?: React.Ref<HTMLInputElement>;
}): React.ReactElement {
  const sizeValue = (size ?? "default") as "sm" | "default" | "lg" | number;

  return (
    <ComboboxPrimitive.Input
      className={cn(
        "min-w-[48px] flex-1 text-[16px]/[24px] text-foreground outline-none sm:text-[14px]/[20px] [[data-slot=combobox-chip]+&]:ps-[2px]",
        sizeValue === "sm" ? "ps-[6px]" : "ps-[8px]",
        className,
      )}
      data-size={typeof sizeValue === "string" ? sizeValue : undefined}
      data-slot="combobox-chips-input"
      size={typeof sizeValue === "number" ? sizeValue : undefined}
      {...props}
    />
  );
}

export function ComboboxInput({
  className,
  showTrigger = true,
  showClear = false,
  startAddon,
  size,
  triggerProps,
  clearProps,
  ...props
}: Omit<ComboboxPrimitive.Input.Props, "size"> & {
  showTrigger?: boolean;
  showClear?: boolean;
  startAddon?: React.ReactNode;
  size?: "sm" | "default" | "lg" | number;
  ref?: React.Ref<HTMLInputElement>;
  triggerProps?: ComboboxPrimitive.Trigger.Props;
  clearProps?: ComboboxPrimitive.Clear.Props;
}): React.ReactElement {
  const sizeValue = (size ?? "default") as "sm" | "default" | "lg" | number;

  return (
    <ComboboxPrimitive.InputGroup
      className="relative not-has-[>*.w-full]:w-fit w-full text-foreground has-disabled:opacity-64"
      data-slot="combobox-input-group"
    >
      {startAddon && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-[0px] start-px z-10 flex items-center ps-[calc(12px-1px)] opacity-80 has-[+[data-size=sm]]:ps-[calc(10px-1px)] [&_svg:not([class*='size-'])]:size-[18px] sm:[&_svg:not([class*='size-'])]:size-[16px] [&_svg]:-mx-[2px]"
          data-slot="combobox-start-addon"
        >
          {startAddon}
        </div>
      )}
      <ComboboxPrimitive.Input
        className={cn(
          startAddon &&
            "data-[size=sm]:*:data-[slot=combobox-input]:ps-[calc(30px-1px)] *:data-[slot=combobox-input]:ps-[calc(34px-1px)] sm:data-[size=sm]:*:data-[slot=combobox-input]:ps-[calc(28px-1px)] sm:*:data-[slot=combobox-input]:ps-[calc(32px-1px)]",
          sizeValue === "sm"
            ? "has-[+[data-slot=combobox-trigger],+[data-slot=combobox-clear]]:*:data-[slot=combobox-input]:pe-[26px]"
            : "has-[+[data-slot=combobox-trigger],+[data-slot=combobox-clear]]:*:data-[slot=combobox-input]:pe-[28px]",
          className,
        )}
        data-slot="combobox-input"
        render={
          <Input
            className="has-disabled:opacity-100"
            nativeInput
            size={sizeValue}
          />
        }
        {...props}
      />
      {showTrigger && (
        <ComboboxTrigger
          className={cn(
            "absolute top-1/2 inline-flex size-[32px] shrink-0 -translate-y-1/2 cursor-pointer items-center justify-center border border-transparent opacity-80 outline-none transition-opacity pointer-coarse:after:absolute pointer-coarse:after:min-h-[44px] pointer-coarse:after:min-w-[44px] hover:opacity-100 has-[+[data-slot=combobox-clear]]:hidden sm:size-[28px] [&_svg:not([class*='size-'])]:size-[18px] sm:[&_svg:not([class*='size-'])]:size-[16px] [&_svg]:pointer-events-none [&_svg]:shrink-0",
            sizeValue === "sm" ? "end-[0px]" : "end-[2px]",
          )}
          {...triggerProps}
        >
          <ComboboxPrimitive.Icon data-slot="combobox-icon">
            <ChevronsUpDownIcon />
          </ComboboxPrimitive.Icon>
        </ComboboxTrigger>
      )}
      {showClear && (
        <ComboboxClear
          className={cn(
            "absolute top-1/2 inline-flex size-[32px] shrink-0 -translate-y-1/2 cursor-pointer items-center justify-center border border-transparent opacity-80 outline-none transition-opacity pointer-coarse:after:absolute pointer-coarse:after:min-h-[44px] pointer-coarse:after:min-w-[44px] hover:opacity-100 has-[+[data-slot=combobox-clear]]:hidden sm:size-[28px] [&_svg:not([class*='size-'])]:size-[18px] sm:[&_svg:not([class*='size-'])]:size-[16px] [&_svg]:pointer-events-none [&_svg]:shrink-0",
            sizeValue === "sm" ? "end-[0px]" : "end-[2px]",
          )}
          {...clearProps}
        >
          <XIcon />
        </ComboboxClear>
      )}
    </ComboboxPrimitive.InputGroup>
  );
}

export function ComboboxTrigger({
  className,
  children,
  ...props
}: ComboboxPrimitive.Trigger.Props): React.ReactElement {
  return (
    <ComboboxPrimitive.Trigger
      className={className}
      data-slot="combobox-trigger"
      {...props}
    >
      {children}
    </ComboboxPrimitive.Trigger>
  );
}

export function ComboboxPopup({
  className,
  children,
  side = "bottom",
  sideOffset = 4,
  alignOffset,
  align = "start",
  anchor: anchorProp,
  portalProps,
  ...props
}: ComboboxPrimitive.Popup.Props & {
  align?: ComboboxPrimitive.Positioner.Props["align"];
  sideOffset?: ComboboxPrimitive.Positioner.Props["sideOffset"];
  alignOffset?: ComboboxPrimitive.Positioner.Props["alignOffset"];
  side?: ComboboxPrimitive.Positioner.Props["side"];
  anchor?: ComboboxPrimitive.Positioner.Props["anchor"];
  portalProps?: ComboboxPrimitive.Portal.Props;
}): React.ReactElement {
  const { chipsRef } = React.useContext(ComboboxContext);
  const anchor = anchorProp ?? chipsRef;

  return (
    <ComboboxPrimitive.Portal {...portalProps}>
      <ComboboxPrimitive.Positioner
        collisionPadding={8}
        align={align}
        alignOffset={alignOffset}
        anchor={anchor}
        className="z-(--z-popup) select-none"
        data-slot="combobox-positioner"
        side={side}
        sideOffset={sideOffset}
      >
        <span className="relative flex max-h-full min-w-(--anchor-width) max-w-(--available-width) origin-(--transform-origin)">
          <ComboboxPrimitive.Popup
            className={cn("flex max-h-[min(var(--available-height),320px)] flex-1 flex-col pt-layer pt-pop-motion", className)}
            data-slot="combobox-popup"
            {...props}
          >
            {children}
          </ComboboxPrimitive.Popup>
        </span>
      </ComboboxPrimitive.Positioner>
    </ComboboxPrimitive.Portal>
  );
}

export function ComboboxItem({
  className,
  children,
  ...props
}: ComboboxPrimitive.Item.Props): React.ReactElement {
  return (
    <ComboboxPrimitive.Item
      className={cn("pt-option ps-[30px] pe-[10px] data-selected:text-primary", className)}
      data-slot="combobox-item"
      {...props}
    >
      <ComboboxPrimitive.ItemIndicator className="absolute left-[8px] inline-flex text-(--ui-accent) [&_svg]:size-[14px]">
        <CheckGlyph aria-hidden="true" />
      </ComboboxPrimitive.ItemIndicator>
      {children}
    </ComboboxPrimitive.Item>
  );
}

export function ComboboxSeparator({
  className,
  ...props
}: ComboboxPrimitive.Separator.Props): React.ReactElement {
  return (
    <ComboboxPrimitive.Separator
      className={cn("mx-[8px] my-[4px] h-px bg-border last:hidden", className)}
      data-slot="combobox-separator"
      {...props}
    />
  );
}

export function ComboboxGroup({
  className,
  ...props
}: ComboboxPrimitive.Group.Props): React.ReactElement {
  return (
    <ComboboxPrimitive.Group
      className={cn("[[role=group]+&]:mt-[6px]", className)}
      data-slot="combobox-group"
      {...props}
    />
  );
}

export function ComboboxGroupLabel({
  className,
  ...props
}: ComboboxPrimitive.GroupLabel.Props): React.ReactElement {
  return (
    <ComboboxPrimitive.GroupLabel
      className={cn(
        "px-[8px] py-[6px] font-medium text-muted-foreground text-[12px]/[16px]",
        className,
      )}
      data-slot="combobox-group-label"
      {...props}
    />
  );
}

export function ComboboxEmpty({
  className,
  ...props
}: ComboboxPrimitive.Empty.Props): React.ReactElement {
  return (
    <ComboboxPrimitive.Empty
      className={cn(
        "not-empty:p-[10px] font-[family-name:var(--ui-sans,var(--font-sans))] text-[13px] text-muted-foreground",
        className,
      )}
      data-slot="combobox-empty"
      {...props}
    />
  );
}

export function ComboboxRow({
  className,
  ...props
}: ComboboxPrimitive.Row.Props): React.ReactElement {
  return (
    <ComboboxPrimitive.Row
      className={className}
      data-slot="combobox-row"
      {...props}
    />
  );
}

export const ComboboxValue: typeof ComboboxPrimitive.Value =
  ComboboxPrimitive.Value;

export function ComboboxList({
  className,
  ...props
}: ComboboxPrimitive.List.Props): React.ReactElement {
  return (
    <ScrollArea overscrollContain scrollbarGutter scrollFade>
      <ComboboxPrimitive.List
        className={cn(
          "not-empty:scroll-py-[4px] not-empty:px-[4px] not-empty:py-[4px] in-data-has-overflow-y:pe-[12px]",
          className,
        )}
        data-slot="combobox-list"
        {...props}
      />
    </ScrollArea>
  );
}

export function ComboboxClear({
  className,
  ...props
}: ComboboxPrimitive.Clear.Props): React.ReactElement {
  return (
    <ComboboxPrimitive.Clear
      className={className}
      data-slot="combobox-clear"
      {...props}
    />
  );
}

export function ComboboxStatus({
  className,
  ...props
}: ComboboxPrimitive.Status.Props): React.ReactElement {
  return (
    <ComboboxPrimitive.Status
      className={cn(
        "px-[12px] py-[8px] font-medium text-muted-foreground text-[12px]/[16px] empty:m-[0px] empty:p-[0px]",
        className,
      )}
      data-slot="combobox-status"
      {...props}
    />
  );
}

export const ComboboxCollection: typeof ComboboxPrimitive.Collection =
  ComboboxPrimitive.Collection;

export function ComboboxChips({
  className,
  children,
  startAddon,
  ...props
}: ComboboxPrimitive.Chips.Props & {
  startAddon?: React.ReactNode;
}): React.ReactElement {
  const { chipsRef } = React.useContext(ComboboxContext);

  return (
    <ComboboxPrimitive.Chips
      className={cn(
        "relative inline-flex min-h-[36px] w-full flex-wrap gap-[4px] border border-input bg-background bg-clip-padding p-[calc(4px-1px)] text-[16px]/[24px] outline-none ring-ring/24 transition-shadow *:min-h-[28px] before:pointer-events-none before:absolute before:inset-[0px] focus-within:border-ring has-disabled:pointer-events-none has-data-[size=lg]:min-h-[40px] has-data-[size=sm]:min-h-[32px] has-aria-invalid:border-destructive/36 has-disabled:opacity-64 focus-within:has-aria-invalid:border-destructive/64 has-data-[size=lg]:*:min-h-[32px] has-data-[size=sm]:*:min-h-[24px] sm:min-h-[32px] sm:text-[14px]/[20px] sm:has-data-[size=lg]:min-h-[36px] sm:has-data-[size=sm]:min-h-[28px] sm:*:min-h-[24px] sm:has-data-[size=lg]:*:min-h-[28px] sm:has-data-[size=sm]:*:min-h-[20px] focus-within-ring",
        className,
      )}
      data-slot="combobox-chips"
      ref={chipsRef as React.Ref<HTMLDivElement> | null}
      {...props}
    >
      {startAddon && (
        <div
          aria-hidden="true"
          className="flex shrink-0 items-center ps-[8px] opacity-80 has-[~[data-size=sm]]:has-[+[data-slot=combobox-chip]]:pe-[6px] has-[~[data-size=sm]]:ps-[6px] has-[+[data-slot=combobox-chip]]:pe-[8px] [&_svg:not([class*='size-'])]:size-[18px] sm:[&_svg:not([class*='size-'])]:size-[16px] [&_svg]:pointer-events-none [&_svg]:-ms-[2px] [&_svg]:-me-[6px]"
          data-slot="combobox-start-addon"
        >
          {startAddon}
        </div>
      )}
      {children}
    </ComboboxPrimitive.Chips>
  );
}

export function ComboboxChip({
  children,
  removeProps,
  ...props
}: ComboboxPrimitive.Chip.Props & {
  removeProps?: ComboboxPrimitive.ChipRemove.Props;
}): React.ReactElement {
  return (
    <ComboboxPrimitive.Chip
      className="flex items-center bg-accent ps-[8px] font-medium text-accent-foreground text-[14px]/[20px] outline-none sm:text-[12px]/[16px] [&_svg:not([class*='size-'])]:size-[16px] sm:[&_svg:not([class*='size-'])]:size-[14px]"
      data-slot="combobox-chip"
      {...props}
    >
      {children}
      <ComboboxChipRemove {...removeProps} />
    </ComboboxPrimitive.Chip>
  );
}

export function ComboboxChipRemove(
  props: ComboboxPrimitive.ChipRemove.Props,
): React.ReactElement {
  return (
    <ComboboxPrimitive.ChipRemove
      className="h-full shrink-0 cursor-pointer px-[6px] opacity-80 hover:opacity-100 [&_svg:not([class*='size-'])]:size-[16px] sm:[&_svg:not([class*='size-'])]:size-[14px]"
      data-slot="combobox-chip-remove"
      {...props}
    >
      <XIcon />
    </ComboboxPrimitive.ChipRemove>
  );
}

export const createComboboxItems: typeof ComboboxPrimitive.createItems =
  ComboboxPrimitive.createItems;

export const useComboboxFilter: typeof ComboboxPrimitive.useFilter =
  ComboboxPrimitive.useFilter;

export { ComboboxPrimitive };
