'use client';

// Every component in components/ui, in each of its states, for one theme column of /demo.
import { useState, type ReactNode } from 'react';
import { CopySimple, MagnifyingGlass, Plus, Trash } from '@phosphor-icons/react';
import { Avatar, AvatarStack } from '@/components/ui/avatar';
import { Button, Loader, Segmented } from '@/components/ui/button';
import { Checkbox, CheckboxCell, RadioGroup, Switch } from '@/components/ui/choice';
import { CodeTabs } from '@/components/ui/code-tabs';
import { Combobox } from '@/components/ui/combobox';
import { Breadcrumb, Card, CodeBlock, EmptyState, Frame, Kbd, Pagination, Separator, SortHeader } from '@/components/ui/data';
import { Badge, Progress, Skeleton, Slider, Status } from '@/components/ui/feedback';
import { Field, Input, InputGroup, NativeSelect, Textarea } from '@/components/ui/field';
import {
  Menu, MenuCheckboxItem, MenuContent, MenuItem, MenuLabel, MenuRadioGroup, MenuRadioItem, MenuSeparator, MenuSub,
  MenuSubContent, MenuSubTrigger, MenuTrigger,
} from '@/components/ui/menu';
import { NumberField } from '@/components/ui/number-input';
import {
  AlertDialog, AlertDialogContent, AlertDialogTrigger, Dialog, DialogContent, DialogTrigger, Popover, PopoverContent,
  PopoverTrigger, Tab, TabPanel, Tabs, TabsList, Tooltip, TooltipProvider,
} from '@/components/ui/overlay';
import { Select } from '@/components/ui/select';
import { UiPortalProvider } from '@/components/ui/portal';
import { toast } from '@/components/ui/toast';
import { BaseSpecimens, ToastSpecimens } from './base-specimens';

/** One theme column. Its floating layers (menus, dialogs, tooltips) mount inside it, so they keep the column's theme. */
export function ThemeColumn({ theme, children }: { theme: 'dark' | 'light'; children: ReactNode }) {
  const [layer, setLayer] = useState<HTMLElement | null>(null);
  return (
    <section className={'demo-col' + (theme === 'light' ? ' pt-light' : '')} aria-label={`${theme} theme`}>
      <UiPortalProvider container={layer}>{children}</UiPortalProvider>
      <div ref={setLayer} />
    </section>
  );
}

const TONES = ['ok', 'warn', 'danger', 'info', 'neutral'] as const;
const VARIANTS = ['primary', 'accent', 'secondary', 'ghost', 'text', 'danger', 'danger-outline', 'danger-ghost'] as const;

function Group({ name, code, children }: { name: string; code?: string; children: ReactNode }) {
  return (
    <div className="demo-group">
      <h3 className="demo-label">{name}{code && <code>{code}</code>}</h3>
      {children}
    </div>
  );
}

const Row = ({ children }: { children: ReactNode }) => <div className="flex flex-wrap items-center gap-2">{children}</div>;

export function Specimens({ id }: { id: string }) {
  const [slider, setSlider] = useState(40);
  const [radio, setRadio] = useState('a');
  const [seg, setSeg] = useState('day');
  const [sel, setSel] = useState('b');
  const [combo, setCombo] = useState<string | null>('a');
  const [num, setNum] = useState('2048');
  const [page, setPage] = useState(2);
  const [code, setCode] = useState('typescript');
  const [checked, setChecked] = useState(true);
  return (
    <TooltipProvider>
      <Group name="Button" code="variant · size · icon · loading · disabled">
        {VARIANTS.map(v => (
          <Row key={v}>
            <Button variant={v}>{v}</Button>
            <Button variant={v} size="sm">small</Button>
            <Button variant={v} disabled>disabled</Button>
            <Button variant={v} loading>loading</Button>
          </Row>
        ))}
        <Row>
          <Button variant="primary"><Plus /> With icon</Button>
          <Button icon aria-label="Add"><Plus /></Button>
          <Button icon size="sm" variant="ghost" aria-label="Copy"><CopySimple /></Button>
          <Button icon size="sm" variant="danger-ghost" aria-label="Delete"><Trash /></Button>
          <Loader /> <Loader size="md" />
        </Row>
      </Group>

      <Group name="Badge and status">
        <Row>
          <Badge>Neutral</Badge><Badge variant="outline">Outline</Badge>
          {TONES.map(t => <Badge key={t} tone={t}>{t}</Badge>)}
        </Row>
        <Row>{TONES.map(t => <Badge key={t} tone={t} variant="outline">{t}</Badge>)}</Row>
        <Row>{TONES.map(t => <Status key={t} tone={t}>{t}</Status>)}</Row>
      </Group>

      <Group name="Toast" code="toast({ tone, title, description, action })">
        <ToastSpecimens />
        <Row>
          <Button size="sm" onClick={() => toast({ tone: 'ok', title: 'Sandbox started', description: 'sbx-7f3a is running in eu-west.' })}>Success</Button>
          <Button size="sm" onClick={() => toast({ tone: 'danger', title: 'Could not reach the API', description: 'Check your connection and try again.' })}>Error</Button>
          <Button size="sm" onClick={() => toast({ tone: 'info', title: 'Snapshot saved' })}>Info</Button>
          <Button size="sm" onClick={() => toast({ tone: 'warn', title: 'Credits running low', description: 'About 2 days left at this rate.', action: { label: 'Add credits', onClick: () => {} } })}>Warning</Button>
        </Row>
      </Group>

      <Group name="Progress, skeleton, slider">
        <Progress label="Disk" value={30} />
        <Progress label="Memory" value={70} tone="warn" detail="7 of 10 GiB" />
        <Skeleton height={12} width="60%" />
        <Slider label="Memory" value={slider} min={0} max={64} format={v => `${v} GiB`} onValueChange={setSlider} help="Drag, or use the arrow keys." />
        <Slider label="Disabled" value={20} disabled onValueChange={() => {}} />
      </Group>

      <Group name="Field and input">
        <Field label="Name" help="Letters, numbers and dashes."><Input placeholder="my-sandbox" /></Field>
        <Field label="Invalid" error="Use only letters, numbers and dashes."><Input defaultValue="bad name!" /></Field>
        <Field label="Read only"><Input readOnly defaultValue="https://api.platinum.dev" /></Field>
        <Field label="Disabled"><Input disabled defaultValue="locked" /></Field>
        <Field label="Notes" optional><Textarea defaultValue="Some text" /></Field>
        <Field label="Region"><InputGroup prefix={<MagnifyingGlass />} suffix="GiB" placeholder="Search" /></Field>
        <Field label="Memory"><NumberField value={num} min={64} step={256} onChange={(e: { target: { value: string } }) => setNum(e.target.value)} /></Field>
      </Group>

      <Group name="Select, combobox, native select">
        <Field label="Template"><Select value={sel} onValueChange={setSel} options={[{ value: 'a', label: 'Ubuntu 24.04' }, { value: 'b', label: 'Node 22', hint: 'default' }, { value: 'c', label: 'Python 3.13' }]} /></Field>
        <Field label="Empty"><Select placeholder="Pick a region" options={[{ value: 'eu', label: 'eu-west' }, { value: 'us', label: 'us-east' }]} onValueChange={() => {}} /></Field>
        <Field label="Search"><Combobox value={combo} onValueChange={setCombo} options={[{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }, { value: 'c', label: 'Gamma' }]} /></Field>
        <Field label="Native"><NativeSelect defaultValue="b"><option value="a">One</option><option value="b">Two</option></NativeSelect></Field>
      </Group>

      <Group name="Checkbox, radio, switch, segmented">
        <Checkbox label="Checked" checked={checked} onChange={e => setChecked(e.target.checked)} help="With help under it." />
        <Checkbox label="Indeterminate" indeterminate />
        <Checkbox label="Disabled" disabled defaultChecked />
        <Row><CheckboxCell aria-label="Select row" defaultChecked /> <span className="text-[13px]">table cell checkbox</span></Row>
        <Switch label="Auto-stop when idle" defaultChecked help="Stops after 15 minutes without activity." />
        <Switch label="Disabled" disabled />
        <RadioGroup name={`${id}-radio`} legend="Plan" value={radio} onValueChange={setRadio}
          options={[{ value: 'a', label: 'Hobby', help: 'Free' }, { value: 'b', label: 'Pro' }, { value: 'c', label: 'Enterprise', disabled: true }]} />
        <Segmented name={`${id}-seg`} label="Range" value={seg} onChange={setSeg}
          options={[{ value: 'day', label: '24h' }, { value: 'week', label: '7d' }, { value: 'month', label: '30d' }]} />
      </Group>

      <Group name="Overlays" code="tooltip · popover · menu · dialog · alert dialog">
        <Row>
          <Tooltip content="Copy the id"><Button size="sm" icon variant="secondary" aria-label="Copy"><CopySimple /></Button></Tooltip>
          <Popover>
            <PopoverTrigger asChild><Button size="sm">Popover</Button></PopoverTrigger>
            <PopoverContent>Short help that sits next to its control.</PopoverContent>
          </Popover>
          <Menu>
            <MenuTrigger asChild><Button size="sm">Menu</Button></MenuTrigger>
            <MenuContent>
              <MenuLabel>Sandbox</MenuLabel>
              <MenuItem icon={<Plus />} shortcut="N">New</MenuItem>
              <MenuItem disabled>Disabled</MenuItem>
              <MenuCheckboxItem checked>Auto-stop</MenuCheckboxItem>
              <MenuSeparator />
              <MenuSub>
                <MenuSubTrigger>Region</MenuSubTrigger>
                <MenuSubContent>
                  <MenuRadioGroup value="eu"><MenuRadioItem value="eu">eu-west</MenuRadioItem><MenuRadioItem value="us">us-east</MenuRadioItem></MenuRadioGroup>
                </MenuSubContent>
              </MenuSub>
              <MenuItem danger icon={<Trash />}>Delete</MenuItem>
            </MenuContent>
          </Menu>
          <Dialog>
            <DialogTrigger asChild><Button size="sm">Dialog</Button></DialogTrigger>
            <DialogContent title="Edit sandbox" description="Changes apply on the next start."
              actions={<><Button variant="ghost">Cancel</Button><Button variant="primary">Save</Button></>}>
              <Field label="Name"><Input defaultValue="sbx-7f3a" /></Field>
            </DialogContent>
          </Dialog>
          <AlertDialog>
            <AlertDialogTrigger asChild><Button size="sm" variant="danger-outline">Alert dialog</Button></AlertDialogTrigger>
            <AlertDialogContent title="Delete sandbox?" description="sbx-7f3a and its disk are permanently deleted." confirm="Delete" onConfirm={() => {}} />
          </AlertDialog>
        </Row>
      </Group>

      <Group name="Tabs">
        <Tabs defaultValue="logs">
          <TabsList><Tab value="logs">Logs</Tab><Tab value="files">Files</Tab><Tab value="ports">Ports</Tab></TabsList>
          <TabPanel value="logs">Logs panel.</TabPanel>
          <TabPanel value="files">Files panel.</TabPanel>
          <TabPanel value="ports">Ports panel.</TabPanel>
        </Tabs>
      </Group>

      <Group name="Code">
        <CodeTabs label="Create a sandbox" value={code} onValueChange={setCode} tabs={[
          { id: 'typescript', label: 'TypeScript', lang: 'typescript', code: "const sbx = await platinum.sandboxes.create({ template: 'node' });" },
          { id: 'python', label: 'Python', lang: 'python', code: "sbx = platinum.sandboxes.create(template='node')" },
          { id: 'bash', label: 'CLI', lang: 'bash', code: 'pt sandbox create --template node' },
        ]} />
        <CodeBlock code={'export PT_API_KEY=pt_live_…\npt sandbox list'} lang="bash" label="shell" />
      </Group>

      <Group name="Card, frame, empty state">
        <Card title="Usage" description="This billing period" actions={<Button size="sm">Details</Button>} footer={<span className="text-[13px]">Resets on the 1st</span>}>
          <span className="text-[13px]">$12.40 of $50.00</span>
        </Card>
        <Frame className="p-4 text-[13px]">A frame: one hairline around one object.</Frame>
        <Frame interactive render={<button type="button" />} className="p-4 text-left text-[13px]">An interactive frame</Frame>
        <EmptyState title="No sandboxes" actions={<Button variant="primary"><Plus /> Create sandbox</Button>}>Isolated computers for your agents.</EmptyState>
      </Group>

      <Group name="Data">
        <Row><Avatar name="Jane Doe" /><Avatar name="Bo Li" size={24} /><AvatarStack people={[{ name: 'Ada L' }, { name: 'Bo L' }, { name: 'Cy M' }, { name: 'Di N' }, { name: 'Ed O' }]} /></Row>
        <Row><Kbd keys={['⌘', 'K']} /> <Kbd keys={['/']} /></Row>
        <Breadcrumb items={[{ label: 'Sandboxes', href: '#' }, { label: 'sbx-7f3a', href: '#' }, { label: 'Files' }]} />
        <Separator />
        <Separator label="or" />
        <Pagination page={page} pageSize={10} total={95} onPage={setPage} noun="sandboxes" />
        <table className="data-table w-full">
          <thead><tr><SortHeader active dir="ascending" onSort={() => {}}>Name</SortHeader><SortHeader active={false} dir="ascending" onSort={() => {}} num>Size</SortHeader></tr></thead>
          <tbody><tr><td>sbx-7f3a</td><td className="text-right">2 GiB</td></tr><tr><td>sbx-91bc</td><td className="text-right">8 GiB</td></tr></tbody>
        </table>
      </Group>

      <BaseSpecimens />
    </TooltipProvider>
  );
}
