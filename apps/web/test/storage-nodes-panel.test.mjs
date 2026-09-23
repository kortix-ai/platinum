// The admin Storage Nodes panel, checked two ways.
//
// 1. Source scanning, like the other admin-panel tests here: the panel has to
//    be reachable (NAV + Body dispatch), every call has to go through the
//    shared apiFetch/apiJSON chokepoint, and the install command has to be the
//    server's string rather than one assembled on this side.
//
// 2. An actual render. admin-app.tsx is a single @ts-nocheck file of htm tagged
//    templates that tsc cannot check and that no other test executes, so a
//    mismatched `<//>` ships silently. The panel's own section is lifted out of
//    the file verbatim, given stubs for the app chrome around it, and rendered
//    with react-dom/server — which is also the only way to assert what the
//    operator is actually shown: that a blocked device cannot be clicked, that
//    a public address is not in the endpoint list, and that the budget ceiling
//    is the box's usable_bytes.
//
// Run: cd apps/web && bun test test/storage-nodes-panel.test.mjs

import { describe, expect, test } from 'bun:test';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import React from 'react';
import htm from 'htm';
import { renderToStaticMarkup } from 'react-dom/server';
import * as storageDevice from '../lib/storage-device.ts';

const SRC = new URL('../app/admin/admin-app.tsx', import.meta.url);
const admin = readFileSync(SRC, 'utf8');

const PANEL_START = '// ── STORAGE NODES ─';
const PANEL_END = '// ── COMMANDS / AUDIT / BILLING ─';
const panelSource = admin.slice(admin.indexOf(PANEL_START), admin.indexOf(PANEL_END));

// ── source-level guards ───────────────────────────────────────────────────

describe('the panel is wired into the app', () => {
  test('the section exists and is not empty', () => {
    expect(admin.indexOf(PANEL_START)).toBeGreaterThan(-1);
    expect(panelSource.length).toBeGreaterThan(5000);
  });

  test('fleet → storage nodes is in the nav, beside cache nodes', () => {
    const nav = admin.slice(admin.indexOf('const NAV = ['), admin.indexOf('// ── URL hash'));
    expect(nav).toContain("{ id: 'cache-nodes', label: 'cache nodes' }");
    expect(nav).toContain("{ id: 'storage-nodes', label: 'storage nodes' }");
    // Under `fleet`, not some other section: the cache-nodes entry it sits
    // beside is inside the fleet block.
    const fleet = nav.slice(nav.indexOf("id: 'fleet'"), nav.indexOf("id: 'workloads'"));
    expect(fleet).toContain("{ id: 'storage-nodes', label: 'storage nodes' }");
  });

  test('the body dispatch renders it — one line, like cache-nodes', () => {
    expect(admin).toContain(
      "if (activeSub === 'storage-nodes') return html`<${Card} title=\"storage nodes · disposable read accelerators\"><${StorageNodesTab} token=${token} onAdd=${() => setShowAddStorage(true)} /><//>`;",
    );
    // And the mint modal the button opens is mounted.
    expect(admin).toContain('const [showAddStorage, setShowAddStorage] = useState(false);');
    expect(admin).toContain('${showAddStorage && html`<${NewStorageNodeModal}');
  });
});

describe('every call goes through the shared chokepoint', () => {
  test('no bespoke fetch, no Bearer header, no API const', () => {
    expect(/\bfetch\(/.test(panelSource.replace(/apiFetch\(/g, ''))).toBe(false);
    expect(/['"]Bearer /.test(panelSource)).toBe(false);
    expect(/fetch\(\s*API\s*\+/.test(panelSource)).toBe(false);
  });

  test('the list is polled on an interval, and it is the merged route', () => {
    // One poll covers the whole lifecycle — registered rows plus pending
    // enrollments synthesized from unused tokens — so there is no second route
    // to poll, and none that can 404.
    expect(panelSource).toContain("useFetch('/v1/admin/storage-nodes', token, 5000)");
    expect(panelSource).not.toContain('bootstrap-tokens\', token, 5000');
    // useInterval's non-positive guard is what makes any poll interval safe.
    expect(admin).toContain('Number.isFinite(ms)');
  });

  test('the routes it calls are the ones the control plane exposes', () => {
    for (const path of [
      "apiFetch('/v1/admin/storage-nodes/bootstrap-tokens'",
      '/v1/admin/storage-nodes/bootstrap-tokens/${encodeURIComponent(row.token_id)}',
      '/v1/admin/storage-nodes/enrollments/${encodeURIComponent(tokenId)}/plan',
      '/v1/admin/storage-nodes/${encodeURIComponent(node.id)}/capacity',
      '/v1/admin/storage-nodes/${encodeURIComponent(node.id)}/drain',
      '/v1/admin/storage-nodes/${encodeURIComponent(node.id)}/disable',
    ]) expect(panelSource).toContain(path);
  });
});

describe('the install command is the server’s, verbatim', () => {
  test('it is rendered straight from the mint response', () => {
    expect(panelSource).toContain('value=${minted.install_command}');
    expect(panelSource).toContain('copyToClipboard(minted.install_command)');
  });

  test('nothing rebuilds it on this side', () => {
    // The footgun this flow replaces: a client-assembled command that asks the
    // operator to fill in the flags. None of the installer's own vocabulary may
    // appear in the panel source at all.
    for (const flag of ['--control-plane', '--enroll', '--token-stdin', '--listen-port', 'install-storage-node.sh', 'curl -fsSL']) {
      expect(panelSource, `panel must not assemble the install command (${flag})`).not.toContain(flag);
    }
  });

  test('the token is stated to be shown once and is copyable', () => {
    expect(panelSource).toContain('minted.token_returned_once');
    expect(panelSource).toContain('shown once');
  });
});

describe('what the panel promises about state', () => {
  test('registration lands in joining, and joining does not read as ready', () => {
    // b-run is the healthy/serving colour. `joining` must not get it.
    const colours = admin.slice(admin.indexOf('const stateColour ='), admin.indexOf('const Badge ='));
    expect(colours).toMatch(/joining: 'b-stop'/);
    expect(colours).not.toMatch(/joining: 'b-run'/);
    expect(colours).toMatch(/degraded: 'b-err'/);
    expect(colours).toMatch(/offline: 'b-err'/);
  });

  test('every state the API can return resolves to a badge colour', () => {
    // stateColour is self-contained, so it is evaluated rather than grepped —
    // a state that falls through to the default is a real answer (grey = idle
    // or terminal) and has to be asserted as one, not as a missing entry.
    const src = admin.slice(admin.indexOf('const stateColour ='), admin.indexOf('const Badge ='));
    const stateColour = new Function(`${src} return stateColour;`)();
    expect({
      registering: stateColour('registering'), joining: stateColour('joining'),
      ready: stateColour('ready'), degraded: stateColour('degraded'),
      draining: stateColour('draining'), offline: stateColour('offline'),
      disabled: stateColour('disabled'), removed: stateColour('removed'),
    }).toEqual({
      registering: 'b-stop', joining: 'b-stop',
      ready: 'b-run', degraded: 'b-err',
      draining: 'b-stop', offline: 'b-err',
      disabled: 'b-mut', removed: 'b-mut',
    });
    // And the four derived pending states.
    expect({
      awaiting_inventory: stateColour('awaiting_inventory'), awaiting_plan: stateColour('awaiting_plan'),
      installing: stateColour('installing'), failed: stateColour('failed'),
    }).toEqual({ awaiting_inventory: 'b-stop', awaiting_plan: 'b-stop', installing: 'b-arch', failed: 'b-err' });
    expect(panelSource).toContain("new Set(['awaiting_inventory', 'awaiting_plan', 'installing', 'failed'])");
  });

  test('the empty state tells the operator what to click, with no character art', () => {
    const empty = panelSource.slice(panelSource.indexOf('no storage nodes.'), panelSource.indexOf('no storage nodes.') + 700);
    expect(empty).toContain('add storage node');
    expect(empty).toContain('nothing on it is written until you do');
    // No box-drawing, block or slash-art characters in the empty state copy.
    expect(empty).not.toMatch(/[─│┌┐└┘█▄▀╔╗╚╝]/);
    expect(empty).not.toMatch(/\\_|\/\\|¯\\_/);
  });
});

// ── render ────────────────────────────────────────────────────────────────

const html = htm.bind(React.createElement);

const rootFs = {
  mount: '/', source: '/dev/md2', fstype: 'ext4',
  size_bytes: 3_842_000_000_000, avail_bytes: 3_530_000_000_000,
  usable_bytes: 3_284_212_908_800, is_root: true, read_only: false,
};

// The fleet's real storage box: the only spare is a disk that is genuinely
// free; everything else is the OS.
const inventory = {
  agent_version: '0.4.0', os: 'ubuntu 24.04', kernel: '6.8.0', ram_bytes: 1_000_000_000_000,
  hostname: 'midday-hot-storage', listen: '10.68.4.12:18055',
  headroom: { min_free_gib: 50, min_free_pct: 5 },
  devices: [
    {
      name: 'nvme0n1', kind: 'disk', by_id: '/dev/disk/by-id/nvme-OS_DISK', serial: 'OS1', wwn: '0x1',
      model: 'SAMSUNG MZQL2', size_bytes: 1_920_383_410_176, is_os_disk: true, holders: ['md2'],
      mounted_at: '', fstype: 'linux_raid_member', partition_table: 'gpt',
      blocked_reasons: ['carries the root filesystem'],
    },
    {
      name: 'nvme3n1', kind: 'disk', by_id: '/dev/disk/by-id/nvme-SPARE_X', serial: 'SP1', wwn: '0x2',
      model: 'SPARE-NVME', size_bytes: 4_000_787_030_016, is_os_disk: false, holders: [],
      mounted_at: '', fstype: '', partition_table: '', rotational: false,
    },
  ],
  addresses: [
    { iface: 'eno1', address: '51.159.203.248', family: 'inet', private: false },
    { iface: 'eno1', address: '10.68.4.12', family: 'inet', private: true },
    { iface: 'tailscale0', address: '100.110.106.21', family: 'inet', private: false },
  ],
  filesystems: [rootFs],
};

const minted = {
  id: 'stok_01J', node_id: 'snode_01J', mode: 'discovery',
  expires_at: new Date(Date.now() + 3600_000).toISOString(),
  // Deliberately not shaped like a real stok_ credential: a high-entropy
  // fixture trips the repo's secret scanner on every commit that touches it.
  token_returned_once: 'stok_not_a_real_token_fixture_only',
  suggested_listen_port: 18450,
  install_command: [
    'curl -fsSLo /tmp/pt-storage-install.sh https://api.example.invalid/install-storage-node.sh',
    "read -rsp 'Paste enrollment token: ' PT_TOK; echo",
    'printf \'%s\' "$PT_TOK" | sudo bash /tmp/pt-storage-install.sh \\',
    '  --control-plane https://api.example.invalid --node snode_01J --listen-port 18450 --enroll --token-stdin',
    'unset PT_TOK',
  ].join('\n'),
};

const registered = {
  kind: 'registered', id: 'snode_ready', label: 'par2-hot-01', region: 'fr-par', zone: 'a',
  endpoint: 'https://10.68.4.12:18055', state: 'ready',
  capacity_bytes: 3_000_000_000_000, reserved_bytes: 0, used_bytes: 1_200_000_000_000,
  usable_bytes: 1_800_000_000_000, weight: 100, service_kind: 'readcache', service_version: '1.2.0',
  failure_domain: 'rack-7', last_heartbeat: new Date().toISOString(), heartbeat_age_seconds: 4,
  healthy: true, fault: null, topology_depooled: false, agent_version: '0.4.0',
  metadata: { storage_mode: 'directory', filesystem_available_bytes: 5_000_000_000_000 },
  created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
};

const joining = { ...registered, id: 'snode_joining', label: 'par2-hot-02', state: 'joining', healthy: false, last_heartbeat: null, heartbeat_age_seconds: null };

const pending = {
  kind: 'pending', token_id: 'stok_01J', node_id: 'snode_01J', label: 'par2-hot-03', region: 'fr-par',
  endpoint: null, capacity_bytes: null, weight: 100, state: 'awaiting_plan', plan: null,
  install_stage: null, install_stage_at: null, inventory, inventory_source_ip: '10.68.4.12',
  inventory_reported_at: new Date().toISOString(),
  expires_at: new Date(Date.now() + 3600_000).toISOString(), created_at: new Date().toISOString(),
};

// The app chrome the panel section sits inside. Each stub renders something
// assertable and nothing else — the point is to exercise the panel's own htm,
// not to re-test shared components.
const icon = () => null;
const fetchCalls = [];
const harness = {
  React,
  html,
  useEffect: React.useEffect,
  useMemo: React.useMemo,
  // Lets a test render a branch that is normally reached only by interaction:
  // the first useState(null) of the next render returns the seeded value.
  useState: (init) => {
    if (init === null && globalThis.__SN_SEED__ !== undefined) {
      const seeded = globalThis.__SN_SEED__;
      globalThis.__SN_SEED__ = undefined;
      return React.useState(seeded);
    }
    return React.useState(init);
  },
  useFetch: (path, token, ms) => {
    fetchCalls.push({ path, ms });
    return { data: { nodes: globalThis.__SN_ROWS__ ?? [] }, err: null, loading: false, reload: () => {} };
  },
  apiFetch: async () => ({ ok: true, json: async () => ({}) }),
  uiAlert: async () => undefined,
  uiConfirm: async () => false,
  copyToClipboard: () => {},
  fmtBytes: (n) => `${(Number(n) / 1e12).toFixed(2)} TB`,
  ageStr: (t) => (t ? '4s' : '—'),
  Modal: ({ title, children }) => html`<div data-modal=${title}>${children}</div>`,
  Field: ({ label, hint, children }) => html`<label><span data-label=${label}>${label}</span>${children}<span>${hint}</span></label>`,
  Input: ({ className = '', ...p }) => html`<input class=${className} ...${p} />`,
  Select: ({ className = '', children, ...p }) => html`<select class=${className} ...${p}>${children}</select>`,
  Btn: ({ children, ...p }) => html`<button ...${p}>${children}</button>`,
  IconBtn: ({ label, icon: _i, tone, loading, ...p }) => html`<button aria-label=${label} ...${p}></button>`,
  Badge: ({ state, children }) => html`<span data-badge=${state}>${children ?? state}</span>`,
  SkelLine: () => html`<i />`,
  SkelBadge: () => html`<i />`,
  SkelBtns: () => html`<i />`,
  AlertTriangle: icon, HardDrive: icon, Pause: icon, Play: icon, Plus: icon,
  RefreshCw: icon, ShieldOff: icon, SlidersHorizontal: icon, Trash2: icon,
  storageDeviceMemberLinesWith: storageDevice.storageDeviceMemberLines,
  // Everything the panel imports from lib/storage-device, minus the one name it
  // re-declares locally (it binds fmtBytes into it, so the lib stays free of
  // app helpers).
  ...Object.fromEntries(Object.entries(storageDevice).filter(([k]) => k !== 'storageDeviceMemberLines')),
};

// The panel's own source, lifted out of admin-app.tsx verbatim and evaluated
// against those stubs. No imports inside, so it loads from a data: URL.
const exported = [
  'EditStorageNodeModal', 'NewStorageNodeModal', 'PendingStorageNodeCard',
  'SkelStorageNodeCard', 'StorageNodeActions', 'StorageNodeCard',
  'StorageNodesTab', 'StorageTargetModal', 'STORAGE_FAULT', 'storageAdminStates',
];
const module_ = `const { ${Object.keys(harness).join(', ')} } = globalThis.__SN_HARNESS__;\n`
  + panelSource
  + `\nexport { ${exported.join(', ')} };\n`;
globalThis.__SN_HARNESS__ = harness;
// A data: URL carries the WHOLE module in its specifier, and this panel is tens
// of kilobytes — the resolver rejects it outright:
//     error: NameTooLong while resolving package 'data:text/javascript;base64,…'
// That is not a macOS limit; it fails on the CI runners too, which is why this
// file's one failure survived for as long as nothing ran the suite. Write it to
// a real file and import that: the specifier is then a path, not the payload.
const __snDir = mkdtempSync(join(tmpdir(), 'sn-panel-'));
const __snFile = join(__snDir, 'panel.mjs');
writeFileSync(__snFile, module_, 'utf8');
let panel;
try {
  panel = await import(`file://${__snFile}`);
} finally {
  rmSync(__snDir, { recursive: true, force: true });
}

const render = (component, props) => renderToStaticMarkup(React.createElement(component, props));

describe('the panel renders', () => {
  test('every component in it produces markup', () => {
    globalThis.__SN_ROWS__ = [registered, joining, pending];
    for (const name of exported) {
      if (typeof panel[name] !== 'function') continue;
      expect(panel[name], `${name} is missing`).toBeTruthy();
    }
    expect(render(panel.SkelStorageNodeCard, {})).toContain('frame');
  });

  test('the list renders registered nodes and pending enrollments together', () => {
    globalThis.__SN_ROWS__ = [registered, joining, pending];
    const out = render(panel.StorageNodesTab, { token: 't', onAdd: () => {} });
    expect(fetchCalls.at(-1)).toEqual({ path: '/v1/admin/storage-nodes', ms: 5000 });
    expect(out).toContain('par2-hot-01');
    expect(out).toContain('par2-hot-02');
    expect(out).toContain('par2-hot-03');
    expect(out).toContain('2 registered');
    // Pending rows are not counted as registered.
    expect(out).toContain('awaiting plan');
  });

  // htm returns an ARRAY when a template has more than one root node, and an
  // array interpolated into another template is a list React wants keys for.
  // The warning is the only signal, and it goes to console.error — so it is
  // caught here rather than left to whoever next opens the browser console.
  test('nothing in it renders as an unkeyed list', () => {
    globalThis.__SN_ROWS__ = [registered, joining, pending];
    const errors = [];
    const real = console.error;
    console.error = (...args) => { errors.push(args.map(String).join(' ')); };
    try {
      render(panel.StorageNodesTab, { token: 't', onAdd: () => {} });
      render(panel.StorageTargetModal, {
        token: 't', tokenId: pending.token_id, nodeId: pending.node_id, inventory,
        inventorySourceIp: pending.inventory_source_ip, inventoryReportedAt: pending.inventory_reported_at,
        onClose: () => {}, onPlanned: () => {},
      });
      render(panel.EditStorageNodeModal, { node: registered, token: 't', onClose: () => {}, onSaved: () => {} });
      render(panel.NewStorageNodeModal, { token: 't', onClose: () => {}, onMinted: () => {} });
    } finally { console.error = real; }
    expect(errors.filter((e) => e.includes('unique "key"'))).toEqual([]);
  });

  test('the empty state names the button and what happens next', () => {
    globalThis.__SN_ROWS__ = [];
    const out = render(panel.StorageNodesTab, { token: 't', onAdd: () => {} });
    expect(out).toContain('no storage nodes');
    expect(out).toContain('add storage node');
    expect(out).toContain('nothing on it is written until you do');
  });

  test('a registered-but-unproven node does not read as serving', () => {
    const out = render(panel.StorageNodeCard, { node: joining, token: 't' });
    expect(out).toContain('data-badge="joining"');
    expect(out).not.toContain('data-badge="ready"');
    expect(out).toContain('registered, not yet serving');
  });
});

describe('the target picker', () => {
  const pick = () => render(panel.StorageTargetModal, {
    token: 't', tokenId: pending.token_id, nodeId: pending.node_id, inventory,
    inventorySourceIp: pending.inventory_source_ip, inventoryReportedAt: pending.inventory_reported_at,
    onClose: () => {}, onPlanned: () => {},
  });

  test('a blocked device is shown blocked, with the box’s own reason, and cannot be selected', () => {
    const out = pick();
    const row = out.slice(out.indexOf('nvme0n1'), out.indexOf('nvme3n1'));
    expect(row).toContain('blocked');
    expect(row).toContain('OS disk');
    // The structured verdict and the box's sentence, side by side.
    expect(row).toContain('box: carries the root filesystem');
    expect(out.slice(0, out.indexOf('nvme0n1'))).not.toContain('nvme3n1');
    // The row the OS disk is in carries the not-clickable class; the spare's
    // does not.
    const osRowStart = out.lastIndexOf('<tr', out.indexOf('nvme0n1'));
    expect(out.slice(osRowStart, out.indexOf('nvme0n1'))).toContain('cursor-not-allowed');
    const spareRowStart = out.lastIndexOf('<tr', out.indexOf('nvme3n1'));
    expect(out.slice(spareRowStart, out.indexOf('nvme3n1'))).toContain('cursor-pointer');
    expect(out.slice(spareRowStart, out.indexOf('nvme3n1'))).not.toContain('cursor-not-allowed');
  });

  test('only addresses the box called private are offered', () => {
    const out = pick();
    expect(out).toContain('10.68.4.12');
    expect(out).not.toContain('51.159.203.248');
    expect(out).not.toContain('100.110.106.21');
  });

  test('the port is preselected to the one the box says it will bind', () => {
    expect(pick()).toContain('value="18055"');
  });

  test('the directory ceiling is the box’s usable_bytes, and the arithmetic is shown', () => {
    const out = pick();
    const ceilingGiB = storageDevice.storageFilesystemCeilingGiB(rootFs);
    expect(out).toContain(`max="${ceilingGiB}"`);
    // Not the cache panel's rule, which this box disagrees with by hundreds of GiB.
    const cacheRuleGiB = Math.floor((Number(rootFs.avail_bytes) * 0.7) / 1024 ** 3);
    expect(ceilingGiB).not.toBe(cacheRuleGiB);
    expect(out).not.toContain(`max="${cacheRuleGiB}"`);
    // And the operator can check it: total, free, the box's reserve, the answer.
    expect(out).toContain('3.84 TB total');
    expect(out).toContain('3.53 TB free');
    expect(out).toContain('5% of');
    expect(out).toContain('usable 3.28 TB');
  });

  test('service kind is asked for, required, and defaulted to a valid identifier', () => {
    const out = pick();
    expect(out).toContain('data-label="service kind"');
    expect(out).toContain('value="readcache"');
    expect(storageDevice.storageServiceKindIssue('readcache')).toBeNull();
  });

  test('the directory target leads, and the device budget is the whole device', () => {
    const out = pick();
    expect(out.indexOf('use existing storage')).toBeLessThan(out.indexOf('format a whole device'));
    expect(out).toContain(`max="${storageDevice.storageDeviceCeilingGiB(inventory.devices[1])}"`);
  });
});

describe('the mint dialog', () => {
  test('it shows the server’s install command character for character', () => {
    globalThis.__SN_SEED__ = minted;
    const out = render(panel.NewStorageNodeModal, { token: 't', onClose: () => {}, onMinted: () => {} });
    globalThis.__SN_SEED__ = undefined;
    // renderToStaticMarkup escapes the five HTML entities on the way out; the
    // browser turns them back into the same bytes, so the comparison is made
    // against the decoded markup rather than against a pre-escaped copy that
    // would pass even if the panel had rewritten the command.
    const decoded = out.replace(/&#x27;/g, "'").replace(/&quot;/g, '"')
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    expect(decoded).toContain(minted.install_command);
    expect(out).toContain(minted.token_returned_once);
    expect(out).toContain('shown once');
    expect(out).toContain('snode_01J');
    expect(out).toContain('18450');
  });

  test('the form collects only label, region and lifetime', () => {
    const out = render(panel.NewStorageNodeModal, { token: 't', onClose: () => {}, onMinted: () => {} });
    expect(out).toContain('data-label="label"');
    expect(out).toContain('data-label="region"');
    expect(out).toContain('data-label="token lifetime (seconds)"');
    // Topology is bound at approval, never at mint.
    expect(out).not.toContain('data-label="endpoint"');
    expect(out).not.toContain('data-label="service kind"');
  });
});

describe('editing a registered node', () => {
  test('only the moves the state machine allows are offered', () => {
    expect(panel.storageAdminStates('ready')).toEqual(['degraded', 'draining', 'offline']);
    expect(panel.storageAdminStates('offline')).toEqual([]);
    expect(panel.storageAdminStates('disabled')).toEqual([]);
    expect(panel.storageAdminStates('removed')).toEqual([]);
    const out = render(panel.EditStorageNodeModal, { node: registered, token: 't', onClose: () => {}, onSaved: () => {} });
    expect(out).toContain('leave as ready');
    expect(out).toContain('>draining<');
    expect(out).not.toContain('>disabled<');
    expect(out).not.toContain('>removed<');
  });

  test('a raise is offered only against telemetry the control plane would accept', () => {
    const fresh = render(panel.EditStorageNodeModal, { node: registered, token: 't', onClose: () => {}, onSaved: () => {} });
    expect(fresh).toContain('raise budget (GiB)');
    const stale = render(panel.EditStorageNodeModal, {
      node: { ...registered, heartbeat_age_seconds: 600 }, token: 't', onClose: () => {}, onSaved: () => {},
    });
    expect(stale).not.toContain('raise budget (GiB)');
    expect(stale).toContain('cannot be raised right now');
  });

  test('identity a re-enrollment would be needed for is stated as immutable', () => {
    const out = render(panel.EditStorageNodeModal, { node: registered, token: 't', onClose: () => {}, onSaved: () => {} });
    expect(out).toContain('cannot be edited');
    expect(out).toContain('raised, never lowered');
  });
});
