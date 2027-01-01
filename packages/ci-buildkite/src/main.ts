// platinum-buildkite-scaler entry point.

import { BuildkiteClient } from './buildkite.ts';
import { ConfigError, USAGE, loadConfig, parseArgs, type Config } from './config.ts';
import { PlatinumClient } from './platinum.ts';
import { Scaler, consoleLogger, type Logger } from './scaler.ts';
import { StateStore } from './state.ts';

export function buildScaler(cfg: Config, log: Logger = consoleLogger): Scaler {
  const platinum = new PlatinumClient({ baseUrl: cfg.platinumUrl, apiKey: cfg.platinumKey });
  const buildkite = new BuildkiteClient({
    agentEndpoint: cfg.agentEndpoint, agentToken: cfg.agentToken,
    apiEndpoint: cfg.apiEndpoint, apiToken: cfg.apiToken, org: cfg.org,
  });
  return new Scaler(cfg, { platinum, buildkite, log, state: cfg.stateFile ? new StateStore(cfg.stateFile) : undefined });
}

/** Run until stopped. Exported for tests; `signal` stands in for SIGTERM. */
export async function run(cfg: Config, scaler: Scaler, log: Logger, signal: AbortSignal): Promise<void> {
  const resumed = await scaler.resume();
  log('info', 'scaler started', {
    mode: cfg.mode, queue: cfg.queue, size: cfg.size, image: cfg.image, max_runners: cfg.maxRunners,
    ttl: cfg.ttlSeconds, caches: cfg.caches.map((c) => `${c.tag}:${c.path}`).join(',') || undefined,
    cache_promote: cfg.caches.length ? cfg.cachePromote : undefined,
    protected_branches: cfg.caches.length && cfg.cachePromote === 'protected'
      ? (cfg.protectedBranches.join(',') || 'pipeline default branch') : undefined,
    protected_sources: cfg.caches.length && cfg.cachePromote === 'protected' ? cfg.protectedSources.join(',') : undefined,
    resumed: resumed || undefined, platinum: cfg.platinumUrl,
  });
  const promotion = scaler.describePromotion();
  if (promotion) log('warn', promotion);
  let failures = 0;
  while (!signal.aborted) {
    try {
      const n = await scaler.tick();
      if (n) log('info', 'started runners', { count: n, inflight: scaler.inflightCount });
      failures = 0;
    } catch (e) {
      failures++;
      log('warn', 'scheduling pass failed', { error: e instanceof Error ? e.message : String(e), consecutive: failures });
    }
    if (cfg.once) break;
    // Back off on repeated Buildkite errors (rate limit, outage), up to a minute.
    const wait = failures ? Math.min(60_000, cfg.pollIntervalMs * 2 ** Math.min(failures, 6)) : cfg.pollIntervalMs;
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, wait);
      signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
    });
  }
  scaler.stop();
  if (cfg.once || cfg.drainOnExit) {
    if (scaler.inflightCount) log('info', 'waiting for in-flight runners', { inflight: scaler.inflightCount });
    await scaler.settle();
  }
  log('info', 'scaler stopped', scaler.stats);
}

export async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  let cfg: Config;
  try {
    if (parseArgs(argv).help) { process.stdout.write(USAGE); return 0; }
    cfg = loadConfig(argv);
  } catch (e) {
    if (e instanceof ConfigError) { process.stderr.write(`error: ${e.message}\n\n${USAGE}`); return 2; }
    throw e;
  }
  const log = consoleLogger;
  const scaler = buildScaler(cfg, log);
  const ctl = new AbortController();
  let signals = 0;
  const onSignal = (sig: string) => {
    signals++;
    if (signals === 1) {
      log('info', `${sig}: no new runners; ${cfg.drainOnExit ? 'finishing in-flight jobs (signal again to exit now)' : 'exiting'}`);
      ctl.abort();
    } else {
      log('warn', `${sig}: exiting now; in-flight VMs expire by their TTL`);
      process.exit(130);
    }
  };
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));
  await run(cfg, scaler, log, ctl.signal);
  return 0;
}
