import { scopeAllows, type ScopeAction } from '../../scopes';

const READ_ONLY_FILESYSTEM_RPCS = new Set(['ListDir', 'Stat']);
const READ_ONLY_PROCESS_RPCS = new Set(['List', 'Connect']);

export function requiredEnvdAction(method: string, pathname: string): ScopeAction {
  if (pathname === '/health') return 'read';
  if (pathname === '/files') return method === 'GET' || method === 'HEAD' ? 'read' : 'write';
  const filesystem = /\/filesystem\.Filesystem\/([A-Za-z]+)$/.exec(pathname);
  if (filesystem) return READ_ONLY_FILESYSTEM_RPCS.has(filesystem[1]) ? 'read' : 'write';
  const process = /\/process\.Process\/([A-Za-z]+)$/.exec(pathname);
  if (process) return READ_ONLY_PROCESS_RPCS.has(process[1]) ? 'read' : 'write';
  return 'write';
}

export function envdScopeAllowed(
  auth: { role?: string | null; scopes?: string[] | null },
  action: ScopeAction,
): boolean {
  if (auth.role === 'host' || auth.role === 'cache') return false;
  if (auth.role === 'admin' || !Array.isArray(auth.scopes)) return true;
  return scopeAllows(auth.scopes, 'sandboxes', action);
}
