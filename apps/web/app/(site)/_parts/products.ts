// What the homepage concept sells, in one place: the three products, their
// lights (one colour each, as on /brand), the mega-menu entries, the
// product cards, and the inference lineup. Model facts come from
// apps/api/src/inferenceModels.ts and docs/inference.md on main.

import type { GenId } from '../../brand/_kit/gen';

export type ProductId = 'sandboxes' | 'volumes' | 'inference';

export type Product = {
  id: ProductId;
  ix: string;
  name: string;
  light: string;
  lightName: string;
  line: string;
  menu: { label: string; note: string; href: string }[];
  /** the product card: three points and its section's plate */
  card: { points: string[]; g: GenId; seed: number };
};

export const PRODUCTS: Product[] = [
  {
    id: 'sandboxes', ix: '01', name: 'Sandboxes', light: '#8b7bff', lightName: 'Ion Violet',
    line: 'A full computer per agent, started when you ask.',
    menu: [
      { label: 'On demand', note: 'Its own Linux kernel, isolated like a VM', href: '#sandboxes' },
      { label: 'Snapshot & fork', note: 'Freeze one state, fork it at any time', href: '#swarms' },
      { label: 'Egress & secrets', note: 'Allowlists; secrets bound to one sandbox', href: '#sandboxes' },
    ],
    card: { points: ['Its own kernel, disk and network', 'Fork one state into billions', 'Billed by the second'], g: 'rocket', seed: 4 },
  },
  {
    id: 'volumes', ix: '02', name: 'Volumes', light: '#3d6bff', lightName: 'Cobalt',
    line: 'One filesystem, mounted into any sandbox.',
    menu: [
      { label: 'Always in sync', note: 'Every agent, one shared state', href: '#volumes' },
      { label: 'Commit, pull or branch', note: 'Private copies, merged per file', href: '#volumes' },
      { label: 'No sandbox needed', note: 'Read and write straight from the API', href: '#volumes' },
    ],
    card: { points: ['One shared state for billions of agents', 'Always in sync, or commit and pull', 'Branch any version; no sandbox needed'], g: 'contour', seed: 12 },
  },
  {
    id: 'inference', ix: '03', name: 'Inference', light: '#4dff9a', lightName: 'Phosphor',
    line: 'Models from China, with zero data retention.',
    menu: [
      { label: 'DeepSeek V4.1 Flash', note: '1M context · $0.30 / $1.20 per 1M', href: '#model-deepseek' },
      { label: 'GLM 5.3 Flash', note: '1M context · $0.15 / $0.50 per 1M', href: '#model-glm' },
      { label: 'Zero data retention', note: 'Never stored, never trained on', href: '#inference' },
    ],
    card: { points: ['DeepSeek V4.1 Flash and GLM 5.3 Flash', 'Zero data retention on every request', 'One price per model, at every hour'], g: 'globe', seed: 5 },
  },
];

export const product = (id: ProductId) => PRODUCTS.find((p) => p.id === id)!;

export type Model = {
  id: string; anchor: string; name: string; maker: string; mono: string;
  context: string; maxOut: string; vision: boolean; efforts: string[];
  price: { input: string; cached: string; output: string };
};

export const MODELS: Model[] = [
  {
    id: 'deepseek-v4.1-flash', anchor: 'model-deepseek', name: 'DeepSeek V4.1 Flash', maker: 'DeepSeek', mono: 'DS',
    context: '1M', maxOut: '65,536', vision: true, efforts: ['none', 'low', 'high', 'max'],
    price: { input: '0.30', cached: '0.006', output: '1.20' },
  },
  {
    id: 'glm-5.3-flash', anchor: 'model-glm', name: 'GLM 5.3 Flash', maker: 'Z.ai', mono: 'Z',
    context: '1M', maxOut: '65,536', vision: true, efforts: ['low', 'high', 'max'],
    price: { input: '0.15', cached: '0.03', output: '0.50' },
  },
];
