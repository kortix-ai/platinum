// The region_state key of a browser's handoff (live.ts). Its own module so that what only needs the
// key (directRouting.ts, on the host routes) does not load the handoff machinery with it.
export const HANDOFF_KEY_PREFIX = 'browser.handoff.';
export const handoffKey = (sandboxId: string) => `${HANDOFF_KEY_PREFIX}${sandboxId}`;
