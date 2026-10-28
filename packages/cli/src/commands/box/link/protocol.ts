// The link between a computer and its boxes: shared names and message shapes.
export const AGENT_PORT = 47000;
export const SOCKET_PATH = '/tmp/pt-link-1000.sock';
export const SECRET_PATH = '/run/pt-link/secret';

/** Ports never forwarded: privileged ones, ssh, and the link agent itself. */
export const NOT_FORWARDED = (p: number) => p < 1024 || p === AGENT_PORT;

export type LinkOp =
  | 'info' | 'fs.list' | 'fs.stat' | 'fs.read' | 'fs.write' | 'fs.mkdir'
  | 'open' | 'clipboard.copy' | 'clipboard.paste' | 'notify' | 'exec' | 'status';

export interface LinkRequest { id: number; op: LinkOp; args?: Record<string, any> }
export interface LinkResponse { id: number; ok: boolean; result?: any; error?: string }

/** What the user allowed boxes to do on this computer (~/.config/platinum/link.json). */
export interface LinkPolicy {
  /** Roots boxes may read (and with `write`, write) under. `~` is this computer's home. */
  files: string[];
  write: boolean;
  open: boolean;
  clipboard: boolean;
  exec: boolean;
}
export const DEFAULT_POLICY: LinkPolicy = { files: [], write: false, open: true, clipboard: true, exec: false };
