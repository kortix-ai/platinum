"use client";
import { Check as CheckGlyph } from "@phosphor-icons/react";

import { mergeProps } from "@base-ui/react/merge-props";
import { Select as SelectPrimitive } from "@base-ui/react/select";
import { useRender } from "@base-ui/react/use-render";
import { cva, type VariantProps } from "class-variance-authority";
import { CaretDown as ChevronDownIcon, CaretUpDown as ChevronsUpDownIcon, CaretUp as ChevronUpIcon } from "@phosphor-icons/react";
import type * as React from "react";
import { cn } from "@/lib/utils";

export const Select: typeof SelectPrimitive.Root = SelectPrimitive.Root;

// The trigger looks like the input: Obel Mono 13px, 40px tall, the accent edge with the halo on keyboard focus and
// while open, the red edge when invalid.
export const selectTriggerVariants = cva(
  [
    "relative box-border inline-flex w-full min-w-0 cursor-pointer select-none items-center justify-between gap-[12px] border border-input bg-background px-[12px] text-left text-primary outline-none",
    "font-[family-name:var(--ui-mono,var(--font-mono))] text-[13px]",
    "transition-[border-color] duration-120 ease-[cubic-bezier(.2,.7,.2,1)]",
    "focus-visible:border-(--ui-accent) focus-visible:[box-shadow:0_0_0_3px_var(--ui-ring)]",
    "data-popup-open:border-(--ui-accent) data-popup-open:[box-shadow:0_0_0_3px_var(--ui-ring)]",
    "pointer-fine:hover:not-disabled:not-data-popup-open:not-focus-visible:border-(--ui-ctl-hover)",
    "aria-invalid:border-destructive data-placeholder:text-muted-foreground",
    "disabled:cursor-not-allowed disabled:opacity-42 data-disabled:cursor-not-allowed data-disabled:opacity-42",
    "forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-[Highlight]",
  ].join(" "),
  {
    defaultVariants: { size: "default" },
    variants: {
      size: { default: "h-[36px]", lg: "h-[40px]", sm: "h-[32px] gap-[6px] px-[10px]" },
    },
  },
);

export const selectTriggerIconClassName = "size-[16px] shrink-0 text-muted-foreground";

export interface SelectButtonProps extends useRender.ComponentProps<"button"> {
  size?: VariantProps<typeof selectTriggerVariants>["size"];
}

export function SelectButton({
  className,
  size,
  render,
  children,
  ...props
}: SelectButtonProps): React.ReactElement {
  const typeValue: React.ButtonHTMLAttributes<HTMLButtonElement>["type"] =
    render ? undefined : "button";

  const defaultProps = {
    children: (
      <>
        <span className="flex-1 truncate in-data-placeholder:text-muted-foreground/72">
          {children}
        </span>
        <ChevronsUpDownIcon className={selectTriggerIconClassName} />
      </>
    ),
    className: cn(selectTriggerVariants({ size }), "min-w-[0px]", className),
    "data-slot": "select-button",
    type: typeValue,
  };

  return useRender({
    defaultTagName: "button",
    props: mergeProps<"button">(defaultProps, props),
    render,
  });
}

export function SelectTrigger({
  className,
  size = "default",
  children,
  ...props
}: SelectPrimitive.Trigger.Props &
  VariantProps<typeof selectTriggerVariants>): React.ReactElement {
  return (
    <SelectPrimitive.Trigger
      className={cn(selectTriggerVariants({ size }), className)}
      data-slot="select-trigger"
      {...props}
    >
      {children}
      <SelectPrimitive.Icon data-slot="select-icon">
        <ChevronDownIcon className={selectTriggerIconClassName} />
      </SelectPrimitive.Icon>
    </SelectPrimitive.Trigger>
  );
}

export function SelectValue({
  className,
  ...props
}: SelectPrimitive.Value.Props): React.ReactElement {
  return (
    <SelectPrimitive.Value
      className={cn(
        "flex-1 truncate data-placeholder:text-muted-foreground",
        className,
      )}
      data-slot="select-value"
      {...props}
    />
  );
}

export function SelectPopup({
  className,
  children,
  side = "bottom",
  sideOffset = 4,
  align = "start",
  alignOffset = 0,
  alignItemWithTrigger = false,
  anchor,
  portalProps,
  ...props
}: SelectPrimitive.Popup.Props & {
  portalProps?: SelectPrimitive.Portal.Props;
  side?: SelectPrimitive.Positioner.Props["side"];
  sideOffset?: SelectPrimitive.Positioner.Props["sideOffset"];
  align?: SelectPrimitive.Positioner.Props["align"];
  alignOffset?: SelectPrimitive.Positioner.Props["alignOffset"];
  alignItemWithTrigger?: SelectPrimitive.Positioner.Props["alignItemWithTrigger"];
  anchor?: SelectPrimitive.Positioner.Props["anchor"];
}): React.ReactElement {
  return (
    <SelectPrimitive.Portal {...portalProps}>
      <SelectPrimitive.Positioner
        collisionPadding={8}
        align={align}
        alignItemWithTrigger={alignItemWithTrigger}
        alignOffset={alignOffset}
        anchor={anchor}
        className="z-(--z-popup) select-none"
        data-slot="select-positioner"
        side={side}
        sideOffset={sideOffset}
      >
        <SelectPrimitive.Popup
          className="origin-(--transform-origin) text-foreground outline-none pt-pop-motion"
          data-slot="select-popup"
          {...props}
        >
          <SelectPrimitive.ScrollUpArrow
            className="absolute top-0 z-(--z-popup) flex h-[24px] w-full cursor-default items-center justify-center bg-card text-muted-foreground"
            data-slot="select-scroll-up-arrow"
          >
            <ChevronUpIcon className="relative size-[18px] sm:size-[16px]" />
          </SelectPrimitive.ScrollUpArrow>
          <div className="relative h-full min-w-[max(var(--anchor-width),180px)] pt-layer">
            <SelectPrimitive.List
              className={cn(
                "max-h-[min(320px,var(--available-height))] overflow-y-auto p-[4px]",
                className,
              )}
              data-slot="select-list"
            >
              {children}
            </SelectPrimitive.List>
          </div>
          <SelectPrimitive.ScrollDownArrow
            className="absolute bottom-0 z-(--z-popup) flex h-[24px] w-full cursor-default items-center justify-center bg-card text-muted-foreground"
            data-slot="select-scroll-down-arrow"
          >
            <ChevronDownIcon className="relative size-[18px] sm:size-[16px]" />
          </SelectPrimitive.ScrollDownArrow>
        </SelectPrimitive.Popup>
      </SelectPrimitive.Positioner>
    </SelectPrimitive.Portal>
  );
}

export function SelectItem({
  className,
  children,
  hint,
  ...props
}: SelectPrimitive.Item.Props & { hint?: React.ReactNode }): React.ReactElement {
  return (
    <SelectPrimitive.Item
      className={cn("pt-option ps-[30px] pe-[10px] data-selected:text-primary", className)}
      data-slot="select-item"
      {...props}
    >
      <SelectPrimitive.ItemIndicator className="absolute left-[8px] inline-flex text-(--ui-accent) [&_svg]:size-[14px]">
        <CheckGlyph aria-hidden="true" />
      </SelectPrimitive.ItemIndicator>
      <SelectPrimitive.ItemText className="min-w-0 wrap-anywhere">{children}</SelectPrimitive.ItemText>
      {hint && <span className="ms-auto text-[12px] text-muted-foreground">{hint}</span>}
    </SelectPrimitive.Item>
  );
}

export function SelectSeparator({
  className,
  ...props
}: SelectPrimitive.Separator.Props): React.ReactElement {
  return (
    <SelectPrimitive.Separator
      className={cn("-mx-[4px] my-[4px] h-px bg-border", className)}
      data-slot="select-separator"
      {...props}
    />
  );
}

export function SelectGroup(
  props: SelectPrimitive.Group.Props,
): React.ReactElement {
  return <SelectPrimitive.Group data-slot="select-group" {...props} />;
}

export function SelectLabel({
  className,
  ...props
}: SelectPrimitive.Label.Props): React.ReactElement {
  return (
    <SelectPrimitive.Label
      className={cn(
        "ui-label",
        className,
      )}
      data-slot="select-label"
      {...props}
    />
  );
}

export function SelectGroupLabel(
  props: SelectPrimitive.GroupLabel.Props,
): React.ReactElement {
  return (
    <SelectPrimitive.GroupLabel
      className="px-[10px] pt-[8px] pb-[4px] text-[11px] uppercase tracking-[.06em] text-muted-foreground"
      data-slot="select-group-label"
      {...props}
    />
  );
}

export { SelectPrimitive, SelectPopup as SelectContent };
