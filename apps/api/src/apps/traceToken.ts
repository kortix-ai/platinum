// The key an app's VM sends its traces with. It names one row of app_vms, and
// whose VM that is is read from there, never from what the VM sends. It can
// only write traces, and it is worth nothing once that row is gone.
//
// It is derived and not drawn: making a VM can be tried again, and a second
// try with another body is refused (platform.ts makeVm).
import { createHmac } from 'node:crypto';
import { resolveAppsRootSecret } from '../bootSecrets';
import { sameSecret } from './access';

export const TRACE_TOKEN_HEADER = 'x-platinum-trace-token';
const TOKEN = /^pttr_(avm_[0-9A-Za-z]{26})_([0-9a-f]{64})$/;

const mac = (vmId: string): string => createHmac('sha256', resolveAppsRootSecret()).update(`app-traces:v1:${vmId}`).digest('hex');

export const traceToken = (vmId: string): string => `pttr_${vmId}_${mac(vmId)}`;

/** The app_vms row a token names, or null when we did not make it. Asks nothing of the database. */
export function traceTokenVm(token: string): string | null {
  const [, vmId, signed] = TOKEN.exec(token) ?? [];
  return vmId && sameSecret(signed!, mac(vmId)) ? vmId : null;
}
