// Shared helpers for the experimental Platinum Tabs workspace (app/tabs).
// Isolated from the dashboard on purpose — this is an experimental surface.
import { browserWebSocketOrigin } from '@/lib/runtime-origin';

export type Sandbox = {
  id: string;
  name?: string;
  state?: string;
  region?: string;
  exposedPorts?: number[];
  metadata?: { exposures?: Record<string, { public?: boolean; has_token?: boolean; generation?: number }> };
};

export type Tab =
  | { key: string; kind: 'new'; title: string }
  | { key: string; kind: 'terminal'; title: string; session: string }
  | { key: string; kind: 'browser'; title: string; port: number; url: string | null; error?: string | null };

// ── terminal handle registry ─────────────────────────────────────────────────
// Terminal tabs register an imperative handle (keyed by their tmux session) so the
// mobile key-bar can drive the ACTIVE terminal (send keys, paste an image, focus)
// without prop-drilling refs through the tab layout.
export type TermHandle = { send: (s: string) => void; pasteImage: (b: Blob) => Promise<void>; copy: () => void; focus: () => void };
const termRegistry = new Map<string, TermHandle>();
export function registerTerm(key: string, h: TermHandle) { termRegistry.set(key, h); }
export function unregisterTerm(key: string) { termRegistry.delete(key); }
export function getTerm(key: string): TermHandle | undefined { return termRegistry.get(key); }

// ── network base ────────────────────────────────────────────────────────────
// HTTP rides the same-origin Next proxy (/v1 → api origin). WebSockets CANNOT go
// through that rewrite (it carries HTTP only), so the terminal WS must hit the API
// origin directly; the `pt.session_token` cookie is Domain=.platinum.dev so it
// rides cross-subdomain. Mirrors the dashboard TerminalPane logic exactly.
export function wsBase(): string {
  return browserWebSocketOrigin();
}

async function req(method: string, path: string, opts: RequestInit = {}): Promise<Response> {
  return fetch(path, { method, credentials: 'include', ...opts });
}
export const api = {
  async get<T = any>(path: string): Promise<T> {
    const r = await req('GET', path);
    if (!r.ok) throw Object.assign(new Error(`GET ${path} ${r.status}`), { status: r.status });
    return r.json();
  },
  async post<T = any>(path: string, body?: unknown): Promise<T> {
    const r = await req('POST', path, { headers: { 'Content-Type': 'application/json' }, body: body != null ? JSON.stringify(body) : undefined });
    if (!r.ok) throw Object.assign(new Error(`POST ${path} ${r.status}`), { status: r.status, body: await r.json().catch(() => null) });
    return r.json();
  },
};

// ── box-side state (exec + persistent layout + live tmux sessions) ────────────
// The BOX is the memory: terminals persist as tmux sessions; the tab layout persists
// as a JSON file on the rootfs (survives stop/resume + any device). No localStorage.
export async function exec(sandboxId: string, cmd: string): Promise<{ ok: boolean; stdout: string; exit_code: number }> {
  const r = await api.post<any>(`/v1/sandboxes/${sandboxId}/exec`, { cmd, timeout_ms: 15000 });
  const res = r?.result ?? r ?? {};
  return { ok: !!res.ok, stdout: res.stdout ?? '', exit_code: res.exit_code ?? -1 };
}

// ── enhanced shell (ble.sh) ───────────────────────────────────────────────────
// Syntax highlighting + fish-style autosuggestions IN bash, via ble.sh (Bash Line
// Editor) — it has to run inside the sandbox; the browser only renders the ANSI colours
// the shell emits. Themed with ANSI colour NAMES (cyan/green/…), so the highlighting
// automatically follows whatever terminal colour scheme is selected. Opt-in.
const PT_BLERC = [
  '# platinum enhanced shell — ble.sh, ANSI-themed so it follows the terminal scheme',
  // locate ble.sh RELATIVE to this rc, not via ~/$HOME — the guest PTY env can carry a
  // bad HOME (seen: HOME=/), which would make ~/.pt-shell resolve wrong and silently
  // skip ble.sh. dirname of this file's own path is always right.
  '_pt_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd)"',
  '[ -f ~/.bashrc ] && . ~/.bashrc',
  // the guest PTY env can lack $USER; ble.sh warns loudly about it on start — set it.
  'export USER="${USER:-$(id -un 2>/dev/null || echo root)}"',
  // big, deduped history → strong fish/zsh-style autosuggestions (ble.sh ghost text).
  'export HISTSIZE=100000 HISTFILESIZE=200000 HISTCONTROL=ignoreboth:erasedups',
  'shopt -s histappend 2>/dev/null',
  // the sandbox IS the isolation → let Claude Code run --dangerously-skip-permissions as
  // root (it refuses otherwise "for security reasons"; IS_SANDBOX is the sanctioned opt-in).
  'export IS_SANDBOX=1',
  // guard on BLE_VERSION: ~/.bashrc (sourced above) may already have loaded ble.sh,
  // and sourcing it twice in one shell is not safe.
  'if [ -r "$_pt_dir/ble.sh/ble.sh" ] && [ -z "${BLE_VERSION-}" ]; then',
  '  source "$_pt_dir/ble.sh/ble.sh" --attach=none 2>/dev/null',
  '  if [[ ${BLE_VERSION-} ]]; then',
  '    { ble-face -s auto_complete fg=8',
  '      ble-face -s syntax_error fg=red',
  '      ble-face -s command_builtin fg=cyan',
  '      ble-face -s command_function fg=cyan',
  '      ble-face -s command_alias fg=cyan',
  '      ble-face -s syntax_command fg=cyan',
  '      ble-face -s syntax_quoted fg=green',
  '      ble-face -s syntax_quotation fg=green',
  '      ble-face -s syntax_escape fg=magenta',
  '      ble-face -s syntax_varname fg=yellow',
  '      ble-face -s syntax_expr fg=yellow',
  '      ble-face -s command_option fg=8',
  '      ble-face -s filename_directory fg=blue',
  '      ble-face -s filename_executable fg=green',
  '      ble-face -s region bg=8',
  // The autosuggestion itself. It IS ble.sh's default, but the whole feature the
  // user asks for by name ("show me the command I already ran") hangs off this
  // one option, so it is set explicitly rather than inherited from a default a
  // future ble.sh nightly could flip.
  '      bleopt complete_auto_complete=1',
  // Share history ACROSS live tabs. Without it each tab keeps its own in-memory
  // list until exit, so a command run in tab A is invisible to tab B's
  // suggestions — which reads exactly like "autocomplete is broken" when you
  // work across tabs, and /tabs is a multi-tab workspace by design.
  '      bleopt history_share=1',
  '    } 2>/dev/null',
  '    ble-attach',
  '  fi',
  'fi',
  '',
].join('\n');

// Ensure the enhanced shell is set up. Writes the rc always (fast, idempotent) and
// returns the ABSOLUTE rcfile path when ble.sh is present (tmux runs the session command
// itself and does NOT expand ~, so a "~/…" rcfile would silently be ignored → plain
// bash). If ble.sh isn't installed yet, fires the install in the BACKGROUND (curl + xz
// can exceed the exec window) so it's ready next connect, and returns '' → plain bash.
const shellRcReady = new Map<string, string>(); // sandboxId → abs rc path, once ble.sh is confirmed present
export async function ensureEnhancedShell(sandboxId: string): Promise<string> {
  const cached = shellRcReady.get(sandboxId);
  if (cached) return cached; // reconnects skip the round-trips
  const b64 = typeof btoa !== 'undefined' ? btoa(PT_BLERC) : Buffer.from(PT_BLERC).toString('base64');
  const { stdout: home } = await exec(sandboxId, `mkdir -p ~/.pt-shell && echo ${b64} | base64 -d > ~/.pt-shell/blerc && printf %s "$HOME"`).catch(() => ({ stdout: '' } as any));
  const rc = `${(home || '/root').trim() || '/root'}/.pt-shell/blerc`;
  const { stdout } = await exec(sandboxId, 'test -r ~/.pt-shell/ble.sh/ble.sh && echo yes || echo no').catch(() => ({ stdout: '' } as any));
  if (stdout.includes('yes')) { shellRcReady.set(sandboxId, rc); return rc; }
  const install = "nohup bash -lc 'mkdir -p ~/.pt-shell; command -v xz >/dev/null 2>&1 || { apt-get install -y xz-utils >/dev/null 2>&1 || { apt-get update >/dev/null 2>&1; apt-get install -y xz-utils >/dev/null 2>&1; }; }; cd ~/.pt-shell && curl -fsSL https://github.com/akinomyoga/ble.sh/releases/download/nightly/ble-nightly.tar.xz -o ble.tar.xz && tar xJf ble.tar.xz && rm -rf ble.sh && mv ble-nightly ble.sh && rm -f ble.tar.xz' >/dev/null 2>&1 &";
  exec(sandboxId, install).catch(() => {});
  return '';
}

const LAYOUT_PATH = '/root/.pt-tabs.json';
// Serialized tab (no runtime fields like `key`/`url`): terminal→session, browser→port.
export type TabDesc = { kind: 'terminal'; session: string; title?: string } | { kind: 'browser'; port: number; title?: string };

export async function loadLayout(sandboxId: string): Promise<TabDesc[] | null> {
  try {
    const { stdout } = await exec(sandboxId, `cat ${LAYOUT_PATH} 2>/dev/null || true`);
    const j = JSON.parse(stdout.trim());
    return Array.isArray(j) ? j : null;
  } catch { return null; }
}
export async function saveLayout(sandboxId: string, tabs: TabDesc[]): Promise<void> {
  await fetch(`/v1/sandboxes/${sandboxId}/files?path=${encodeURIComponent(LAYOUT_PATH)}`, {
    method: 'PUT', credentials: 'include', body: JSON.stringify(tabs),
  }).catch(() => {});
}
export async function listTmux(sandboxId: string): Promise<string[]> {
  try {
    const { stdout } = await exec(sandboxId, `tmux ls -F '#{session_name}' 2>/dev/null | grep '^pt-' || true`);
    return stdout.split('\n').map((s) => s.trim()).filter((s) => s.startsWith('pt-'));
  } catch { return []; }
}
export async function killTmux(sandboxId: string, session: string): Promise<void> {
  const s = session.replace(/[^A-Za-z0-9_-]/g, '');
  await exec(sandboxId, `tmux kill-session -t ${s} 2>/dev/null || true`).catch(() => {});
}

// Detect ports LISTENING inside the box (so the new-tab screen suggests real ports,
// not just already-exposed ones). ss (iproute2) → netstat fallback; parse the local
// address column (field 4) for the port.
export async function listPorts(sandboxId: string): Promise<number[]> {
  try {
    const { stdout } = await exec(sandboxId, `ss -tlnH 2>/dev/null || ss -tln 2>/dev/null || netstat -tln 2>/dev/null`);
    const ports = new Set<number>();
    for (const line of stdout.split('\n')) {
      const f = line.trim().split(/\s+/);
      if (f.length < 4) continue;
      const local = f[3]; // Local Address:Port (both ss and netstat)
      const port = parseInt(local.slice(local.lastIndexOf(':') + 1), 10);
      if (port > 0 && port < 65536) ports.add(port);
    }
    return [...ports].sort((a, b) => a - b);
  } catch { return []; }
}

export type DirEntry = { name: string; is_dir: boolean; size: number };
export async function listDir(sandboxId: string, path: string): Promise<DirEntry[]> {
  const r = await api.get<any>(`/v1/sandboxes/${sandboxId}/files/list?path=${encodeURIComponent(path)}`);
  return (r.entries || []).map((e: any) => ({ name: e.name, is_dir: !!e.is_dir, size: e.size ?? 0 }))
    .sort((a: DirEntry, b: DirEntry) => (a.is_dir === b.is_dir ? a.name.localeCompare(b.name) : a.is_dir ? -1 : 1));
}

// Upload an image (or any blob) into the sandbox and return its in-VM path, so the
// terminal can paste the path — the way Claude Code ingests a pasted/attached image.
export async function uploadPaste(sandboxId: string, blob: Blob, ext: string): Promise<string> {
  const rand = Math.random().toString(36).slice(2, 8) + Date.now().toString(36);
  const path = `/tmp/pt-paste-${rand}.${ext}`;
  const r = await fetch(`/v1/sandboxes/${sandboxId}/files?path=${encodeURIComponent(path)}`, {
    method: 'PUT', credentials: 'include', body: blob,
  });
  if (!r.ok) throw Object.assign(new Error(`upload ${r.status}`), { status: r.status });
  return path;
}

// ── xterm loader ─────────────────────────────────────────────────────────────
// Load xterm + the fit addon from the CDN on demand (the dashboard uses the same
// approach — sidesteps SSR `self`-at-eval crashes and keeps /tabs a plain client
// page with no dynamic() wrapper). Cached; resolves once window.Terminal is ready.
let xtermPromise: Promise<void> | null = null;
export function loadXterm(): Promise<void> {
  if (typeof window === 'undefined') return Promise.resolve();
  if ((window as any).Terminal && (window as any).FitAddon) return Promise.resolve();
  if (xtermPromise) return xtermPromise;
  xtermPromise = new Promise<void>((resolve, reject) => {
    const cssId = 'xterm-css';
    if (!document.getElementById(cssId)) {
      const l = document.createElement('link');
      l.id = cssId; l.rel = 'stylesheet';
      l.href = 'https://cdn.jsdelivr.net/npm/xterm@5.3.0/css/xterm.css';
      document.head.appendChild(l);
    }
    const load = (src: string) => new Promise<void>((res, rej) => {
      const s = document.createElement('script');
      s.src = src; s.onload = () => res(); s.onerror = () => rej(new Error('load ' + src));
      document.head.appendChild(s);
    });
    load('https://cdn.jsdelivr.net/npm/xterm@5.3.0/lib/xterm.js')
      .then(() => load('https://cdn.jsdelivr.net/npm/xterm-addon-fit@0.8.0/lib/xterm-addon-fit.js'))
      // WebGL renderer = crisp, pixel-aligned glyphs (block art / box-drawing render
      // right; the DOM renderer smears them). Best-effort: if the CDN or GL context
      // fails we still resolve and fall back to the DOM renderer.
      .then(() => load('https://cdn.jsdelivr.net/npm/xterm-addon-webgl@0.16.0/lib/xterm-addon-webgl.js').catch(() => {}))
      .then(() => resolve())
      .catch(reject);
  });
  return xtermPromise;
}

// Platinum-dark xterm theme (matches globals.css: #0a0a0c bg, platinum text).
export const XTERM_THEME = {
  background: '#0a0a0c', foreground: '#e8e8ec', cursor: '#e8e8ec', cursorAccent: '#0a0a0c',
  selectionBackground: '#3f3f46', black: '#18181b', brightBlack: '#52525b',
  red: '#f87171', green: '#34d399', yellow: '#fbbf24', blue: '#60a5fa',
  magenta: '#a78bfa', cyan: '#22d3ee', white: '#d4d4d8', brightWhite: '#fafafa',
};

export const IMG_EXT: Record<string, string> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/svg+xml': 'svg',
};
