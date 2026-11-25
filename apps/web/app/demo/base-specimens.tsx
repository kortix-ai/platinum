'use client';

// The rest of the component set (components/base) that components/ui does not wrap yet, each in its main states.
import { useState, type ReactNode } from 'react';
import { CaretDown, ListBullets, MagnifyingGlass, TextB, TextItalic, TextUnderline } from '@phosphor-icons/react';
import { Accordion, AccordionItem, AccordionPanel, AccordionTrigger } from '@/components/base/accordion';
import { Button } from '@/components/base/button';
import { Calendar } from '@/components/base/calendar';
import { Checkbox } from '@/components/base/checkbox';
import { CheckboxGroup } from '@/components/base/checkbox-group';
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@/components/base/collapsible';
import {
  ContextMenu, ContextMenuItem, ContextMenuPopup, ContextMenuSeparator, ContextMenuTrigger,
} from '@/components/base/context-menu';
import { Fieldset, FieldsetLegend } from '@/components/base/fieldset';
import { Group, GroupSeparator, GroupText } from '@/components/base/group';
import { Label } from '@/components/base/label';
import { Meter, MeterIndicator, MeterLabel, MeterTrack, MeterValue } from '@/components/base/meter';
import { PreviewCard, PreviewCardPopup, PreviewCardTrigger } from '@/components/base/preview-card';
import { ScrollArea } from '@/components/base/scroll-area';
import { Sheet, SheetDescription, SheetFooter, SheetHeader, SheetPanel, SheetPopup, SheetTitle, SheetTrigger, SheetClose } from '@/components/base/sheet';
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from '@/components/base/table';
import { ToastPreview } from '@/components/base/toast';
import { Toggle } from '@/components/base/toggle';
import { ToggleGroup, ToggleGroupItem } from '@/components/base/toggle-group';
import { Toolbar, ToolbarButton, ToolbarGroup, ToolbarSeparator } from '@/components/base/toolbar';

function Group_({ name, code, children }: { name: string; code?: string; children: ReactNode }) {
  return (
    <div className="demo-group">
      <h3 className="demo-label">{name}{code && <code>{code}</code>}</h3>
      {children}
    </div>
  );
}

/** The toast, drawn in place: every type, with and without detail and action. */
export function ToastSpecimens() {
  return (
    <div className="flex flex-col gap-2">
      <ToastPreview type="success" title="Sandbox started" description="sbx-7f3a is running in eu-west." />
      <ToastPreview type="error" title="Could not reach the API" description="Check your connection and try again." />
      <ToastPreview type="warning" title="Credits running low" description="About 2 days left at this rate." action="Add credits" />
      <ToastPreview type="info" title="Snapshot saved" />
      <ToastPreview type="loading" title="Starting sandbox…" />
    </div>
  );
}

export function BaseSpecimens() {
  const [day, setDay] = useState<Date | undefined>(new Date(2026, 10, 25));
  const [fmt, setFmt] = useState<string[]>(['bold']);
  return (
    <>
      <Group_ name="Accordion">
        <Accordion defaultValue={['a']}>
          <AccordionItem value="a"><AccordionTrigger>What is a sandbox?</AccordionTrigger><AccordionPanel>An isolated computer your agent runs code in.</AccordionPanel></AccordionItem>
          <AccordionItem value="b"><AccordionTrigger>How is it billed?</AccordionTrigger><AccordionPanel>Per second while it runs.</AccordionPanel></AccordionItem>
        </Accordion>
      </Group_>

      <Group_ name="Collapsible">
        <Collapsible>
          <CollapsibleTrigger render={<Button variant="ghost" size="sm" />}>Advanced settings <CaretDown /></CollapsibleTrigger>
          <CollapsiblePanel><p className="pt-2 text-[13px]">Idle timeout, network rules and environment variables.</p></CollapsiblePanel>
        </Collapsible>
      </Group_>

      <Group_ name="Toggle, toggle group, toolbar">
        <div className="flex flex-wrap items-center gap-2">
          <Toggle aria-label="Bold"><TextB /></Toggle>
          <Toggle defaultPressed aria-label="List"><ListBullets /></Toggle>
          <ToggleGroup value={fmt} onValueChange={v => setFmt(v as string[])} multiple>
            <ToggleGroupItem value="bold" aria-label="Bold"><TextB /></ToggleGroupItem>
            <ToggleGroupItem value="italic" aria-label="Italic"><TextItalic /></ToggleGroupItem>
            <ToggleGroupItem value="underline" aria-label="Underline"><TextUnderline /></ToggleGroupItem>
          </ToggleGroup>
        </div>
        <Toolbar>
          <ToolbarGroup>
            <ToolbarButton render={<Button variant="ghost" size="sm" />}>Start</ToolbarButton>
            <ToolbarButton render={<Button variant="ghost" size="sm" />}>Stop</ToolbarButton>
          </ToolbarGroup>
          <ToolbarSeparator />
          <ToolbarButton render={<Button variant="ghost" size="sm" />}>Fork</ToolbarButton>
        </Toolbar>
      </Group_>

      <Group_ name="Group" code="buttons and text joined into one control">
        <Group>
          <GroupText><MagnifyingGlass /></GroupText>
          <GroupSeparator />
          <Button variant="outline">Search</Button>
          <GroupSeparator />
          <Button variant="outline">Filter</Button>
        </Group>
      </Group_>

      <Group_ name="Fieldset, checkbox group">
        <Fieldset>
          <FieldsetLegend>Notifications</FieldsetLegend>
          <CheckboxGroup defaultValue={['email']}>
            <Label><Checkbox value="email" /> Email</Label>
            <Label><Checkbox value="slack" /> Slack</Label>
          </CheckboxGroup>
        </Fieldset>
      </Group_>

      <Group_ name="Meter">
        <Meter value={62}>
          <div className="flex justify-between"><MeterLabel>Storage</MeterLabel><MeterValue /></div>
          <MeterTrack><MeterIndicator /></MeterTrack>
        </Meter>
      </Group_>

      <Group_ name="Calendar">
        <Calendar mode="single" selected={day} onSelect={setDay} defaultMonth={new Date(2026, 10, 1)} />
      </Group_>

      <Group_ name="Table">
        <Table>
          <TableCaption>Sandboxes in eu-west</TableCaption>
          <TableHeader><TableRow><TableHead>Name</TableHead><TableHead>State</TableHead><TableHead className="text-right">Disk</TableHead></TableRow></TableHeader>
          <TableBody>
            <TableRow><TableCell>sbx-7f3a</TableCell><TableCell>running</TableCell><TableCell className="text-right">2 GiB</TableCell></TableRow>
            <TableRow><TableCell>sbx-91bc</TableCell><TableCell>stopped</TableCell><TableCell className="text-right">8 GiB</TableCell></TableRow>
          </TableBody>
        </Table>
      </Group_>

      <Group_ name="Scroll area">
        <ScrollArea className="h-[120px] border border-border">
          <div className="p-3 text-[13px] leading-6">
            {Array.from({ length: 12 }, (_, i) => <div key={i}>log line {i + 1}: started worker</div>)}
          </div>
        </ScrollArea>
      </Group_>

      <Group_ name="Context menu, preview card, sheet" code="right-click · hover · open">
        <div className="flex flex-wrap items-center gap-2">
          <ContextMenu>
            <ContextMenuTrigger className="flex h-[36px] items-center border border-dashed border-border px-3 text-[13px]">Right-click here</ContextMenuTrigger>
            <ContextMenuPopup>
              <ContextMenuItem>Copy id</ContextMenuItem>
              <ContextMenuItem>Open terminal</ContextMenuItem>
              <ContextMenuSeparator />
              <ContextMenuItem>Delete</ContextMenuItem>
            </ContextMenuPopup>
          </ContextMenu>
          <PreviewCard>
            <PreviewCardTrigger href="#sbx" className="text-[13px] underline underline-offset-4">sbx-7f3a</PreviewCardTrigger>
            <PreviewCardPopup><div className="text-[13px]">Running in eu-west · 2 vCPU · 2 GiB</div></PreviewCardPopup>
          </PreviewCard>
          <Sheet>
            <SheetTrigger render={<Button variant="outline" size="sm" />}>Open sheet</SheetTrigger>
            <SheetPopup>
              <SheetHeader><SheetTitle>New sandbox</SheetTitle><SheetDescription>Pick a template and a size.</SheetDescription></SheetHeader>
              <SheetPanel><p className="text-[13px]">Form fields go here.</p></SheetPanel>
              <SheetFooter><SheetClose render={<Button variant="ghost" />}>Cancel</SheetClose><Button variant="primary">Create</Button></SheetFooter>
            </SheetPopup>
          </Sheet>
        </div>
      </Group_>
    </>
  );
}
