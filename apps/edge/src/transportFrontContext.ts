import { AsyncLocalStorage } from 'node:async_hooks';

/** A raw loopback front installs this only after resolving its private owner id. */
export type TransportFrontOwner = {
  markBodyTransfer(): boolean | void;
  settleBodyTransfer(release: () => void): void;
};

const context = new AsyncLocalStorage<TransportFrontOwner>();
const registered = new Map<string, TransportFrontOwner>();

export const runWithTransportFrontOwner = <T>(owner: TransportFrontOwner, fn: () => T): T => context.run(owner, fn);
export const currentTransportFrontOwner = (): TransportFrontOwner | undefined => context.getStore();
export const registerTransportFrontOwner = (id: string, owner: TransportFrontOwner): void => { registered.set(id, owner); };
export const unregisterTransportFrontOwner = (id: string): void => { registered.delete(id); };
export const transportFrontOwner = (id: string | null): TransportFrontOwner | undefined => id ? registered.get(id) : undefined;

export const markTransportBodyTransfer = (): boolean => context.getStore()?.markBodyTransfer() !== false;
export const settleTransportBodyTransfer = (release: (() => void) | undefined): void => {
  if (!release) return;
  const owner = context.getStore();
  if (owner) owner.settleBodyTransfer(release);
  else release();
};
