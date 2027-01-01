import { cfgNumber } from './config';
import { readWaitSnapshot } from './dbBlockers';
import { createWaitSampler, WAIT_INTERVAL_MS } from './dbWaitSampling';

let leader = () => false;
const sampler = createWaitSampler({ read: readWaitSnapshot,
  until: () => cfgNumber('flags.db_wait_sampling_until_ms'), leader: () => leader(), log: line => console.warn(line) });
let timer: ReturnType<typeof setInterval> | undefined;
export function startDbWaitSampler(isLeader: () => boolean) {
  if (timer) return;
  leader = isLeader;
  timer = setInterval(() => { void sampler.tick(); }, WAIT_INTERVAL_MS);
  timer.unref();
}
export function stopDbWaitSampler() {
  if (timer) clearInterval(timer);
  timer = undefined;
  sampler.stop();
}
export function dbWaitHistory() { return sampler.history(); }
