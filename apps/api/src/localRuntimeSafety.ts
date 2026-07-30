const EXTERNAL_OBSERVABILITY_VARS = [
  'PT_SENTRY_DSN',
  'PT_HEARTBEAT_URL',
  'PT_ALERT_WEBHOOK_URL',
  'PT_ONFAILURE_URL',
] as const;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

export const LOCAL_LIVE_CONTROL_PLANE_OVERRIDE = 'PT_ALLOW_LOCAL_LIVE_CONTROL_PLANE';
export const LOCAL_EXTERNAL_OBSERVABILITY_OVERRIDE = 'PT_ALLOW_LOCAL_EXTERNAL_OBSERVABILITY';

type RuntimeEnv = Record<string, string | undefined>;

export type LocalRuntimeSafety = {
  bindHostname?: string;
  backgroundWorkersEnabled: boolean;
  blockedObservabilityVars: string[];
  refusal?: string;
};

function isExternalUrl(value: string | undefined): boolean {
  if (!value) return false;
  try {
    return !LOOPBACK_HOSTS.has(new URL(value).hostname);
  } catch {
    // A configured non-URL value is unsafe too. Let the owning integration
    // validate it only after the operator explicitly opts into external I/O.
    return true;
  }
}

export function assessLocalRuntimeSafety(
  platform: NodeJS.Platform,
  env: RuntimeEnv,
): LocalRuntimeSafety {
  if (platform !== 'darwin') {
    return { bindHostname: undefined, backgroundWorkersEnabled: true, blockedObservabilityVars: [] };
  }

  const allowLiveControlPlane = env[LOCAL_LIVE_CONTROL_PLANE_OVERRIDE] === '1';
  const allowExternalObservability = env[LOCAL_EXTERNAL_OBSERVABILITY_OVERRIDE] === '1';
  const port = Number.parseInt(env.PORT ?? '3000', 10);

  const blockedObservabilityVars = allowExternalObservability
    ? []
    : EXTERNAL_OBSERVABILITY_VARS.filter((key) => isExternalUrl(env[key]));

  return {
    bindHostname: allowLiveControlPlane ? undefined : '127.0.0.1',
    backgroundWorkersEnabled: allowLiveControlPlane,
    blockedObservabilityVars,
    refusal: port === 3002 && !allowLiveControlPlane
      ? 'refusing to start a macOS control plane on port 3002: that port is polled by a live sandbox host. ' +
        `Set ${LOCAL_LIVE_CONTROL_PLANE_OVERRIDE}=1 only with explicit operator authorization.`
      : undefined,
  };
}

export function enforceLocalRuntimeSafety(
  platform: NodeJS.Platform = process.platform,
  env: RuntimeEnv = process.env,
): LocalRuntimeSafety {
  const safety = assessLocalRuntimeSafety(platform, env);
  if (safety.refusal) throw new Error(safety.refusal);

  for (const key of safety.blockedObservabilityVars) delete env[key];
  if (safety.blockedObservabilityVars.length > 0) {
    console.warn(
      '[local-safety] external observability disabled on macOS: ' +
      safety.blockedObservabilityVars.join(', ') + '. ' +
      `Set ${LOCAL_EXTERNAL_OBSERVABILITY_OVERRIDE}=1 only with explicit operator authorization.`,
    );
  }
  if (!safety.backgroundWorkersEnabled && platform === 'darwin') {
    console.warn(
      '[local-safety] control loops disabled and main server forced to 127.0.0.1 on macOS. ' +
      `Set ${LOCAL_LIVE_CONTROL_PLANE_OVERRIDE}=1 only with explicit operator authorization.`,
    );
  }
  return safety;
}
