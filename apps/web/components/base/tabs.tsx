// Underline tabs: Obel Mono 13px, muted; the selected tab is ink with a 2px accent underline. The weight never changes.
"use client";

import { Tabs as TabsPrimitive } from "@base-ui/react/tabs";
import type * as React from "react";
import { cn } from "@/lib/utils";

export function Tabs({ className, ...props }: TabsPrimitive.Root.Props): React.ReactElement {
  return <TabsPrimitive.Root className={cn("flex flex-col", className)} data-slot="tabs" {...props} />;
}

export function TabsList({ className, ...props }: TabsPrimitive.List.Props): React.ReactElement {
  return (
    <TabsPrimitive.List
      className={cn("flex overflow-x-auto border-b border-border [scrollbar-width:none] [&::-webkit-scrollbar]:hidden", className)}
      data-slot="tabs-list"
      {...props}
    />
  );
}

export function TabsTab({ className, ...props }: TabsPrimitive.Tab.Props): React.ReactElement {
  return (
    <TabsPrimitive.Tab
      className={cn(
        "relative h-[40px] shrink-0 cursor-pointer border-0 bg-transparent px-[14px] outline-none",
        "font-[family-name:var(--ui-mono,var(--font-mono))] text-[13px] text-muted-foreground",
        "transition-colors duration-160 ease-[cubic-bezier(.2,.7,.2,1)] data-active:text-primary pointer-fine:hover:not-data-disabled:not-data-active:text-primary",
        "after:absolute after:inset-x-0 after:-bottom-px after:h-[2px] after:bg-(--ui-accent) after:opacity-0 after:transition-opacity after:duration-160 data-active:after:opacity-100",
        "data-disabled:cursor-not-allowed data-disabled:opacity-42",
        "focus-visible:[box-shadow:inset_0_0_0_1px_var(--ui-accent),inset_0_0_0_4px_var(--ui-ring)]",
        className,
      )}
      data-slot="tabs-tab"
      {...props}
    />
  );
}

export function TabsPanel({ className, ...props }: TabsPrimitive.Panel.Props): React.ReactElement {
  return (
    <TabsPrimitive.Panel
      className={cn("pt-[16px] outline-none focus-visible:[box-shadow:0_0_0_1px_var(--ui-accent),0_0_0_4px_var(--ui-ring)]", className)}
      data-slot="tabs-panel"
      {...props}
    />
  );
}

export { TabsPrimitive, TabsTab as TabsTrigger, TabsPanel as TabsContent };
