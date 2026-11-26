import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import type * as React from "react";
import { cn } from "@/lib/utils";

/** Platinum's frame: one hairline around one object, no fill, no padding (the caller pads). `interactive` brightens the
 *  edge and raises the fill on hover, for a frame that is itself a link or a button. `render` makes it any element. */
export function Frame({
  className,
  interactive = false,
  render,
  ...props
}: useRender.ComponentProps<"div"> & { interactive?: boolean }): React.ReactElement {
  const defaultProps = {
    className: cn(
      "border border-border",
      interactive && "transition-[background-color,border-color] duration-120 pointer-fine:hover:border-(--ui-ctl) pointer-fine:hover:bg-muted",
      "*:[[data-slot=frame-panel]+[data-slot=frame-panel]]:mt-[4px]",
      className,
    ),
    "data-slot": "frame",
  };
  return useRender({ defaultTagName: "div", props: mergeProps<"div">(defaultProps, props), render });
}

export function FramePanel({
  className,
  ...props
}: React.ComponentProps<"div">): React.ReactElement {
  return (
    <div
      className={cn(
        "relative border bg-background bg-clip-padding p-[20px] before:pointer-events-none before:absolute before:inset-[0px]",
        className,
      )}
      data-slot="frame-panel"
      {...props}
    />
  );
}

export function FrameHeader({
  className,
  ...props
}: React.ComponentProps<"header">): React.ReactElement {
  return (
    <header
      className={cn("flex flex-col px-[20px] py-[16px]", className)}
      data-slot="frame-panel-header"
      {...props}
    />
  );
}

export function FrameTitle({
  className,
  ...props
}: React.ComponentProps<"div">): React.ReactElement {
  return (
    <div
      className={cn("font-semibold text-[14px]/[20px]", className)}
      data-slot="frame-panel-title"
      {...props}
    />
  );
}

export function FrameDescription({
  className,
  ...props
}: React.ComponentProps<"div">): React.ReactElement {
  return (
    <div
      className={cn("text-muted-foreground text-[14px]/[20px]", className)}
      data-slot="frame-panel-description"
      {...props}
    />
  );
}

export function FrameFooter({
  className,
  ...props
}: React.ComponentProps<"footer">): React.ReactElement {
  return (
    <footer
      className={cn("px-[20px] py-[16px]", className)}
      data-slot="frame-panel-footer"
      {...props}
    />
  );
}
