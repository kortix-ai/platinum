// What an app's VM is told so that the OpenTelemetry SDK in it, if it has one,
// sends its traces here (api/otlp.ts). Only traces: its metrics and logs go on
// where they went, and our key never travels with them.
//
// An app that says itself where its traces go is told nothing: the variable for
// traces wins over the general one, so ours would take them from there, and an
// SDK mixes what it is told key by key. So any setting of an exporter switches
// ours off as a whole. Those of its owner are seen here. Those that its image
// was built with are seen only in the VM: that is given ours as one variable,
// and pt-init (infra/scripts/template-from-docker.sh) makes the SDK's of it
// unless the image has its own. An image from before that leaves it unread.
import { publicApiUrl } from '../publicUrl';
import { telemetryOn } from '../telemetry/store';
import { TRACE_TOKEN_HEADER, traceToken } from './traceToken';

/** The variables of the VM of this row, for a release that sends its traces to `url`. */
export const traceVars = (url: string, vmId: string): Record<string, string> => ({
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: url,
  OTEL_EXPORTER_OTLP_TRACES_HEADERS: `${TRACE_TOKEN_HEADER}=${traceToken(vmId)}`,
  OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: 'http/protobuf',
  OTEL_EXPORTER_OTLP_TRACES_COMPRESSION: 'gzip',
});

/** They as the one variable that the VM is given. None of them has a space in it. */
export const traceEnv = (url: string, vmId: string): Record<string, string> =>
  ({ PT_APP_OTEL: Object.entries(traceVars(url, vmId)).map(([k, v]) => `${k}=${v}`).join(' ') });

const OWN = /^OTEL_(EXPORTER_|TRACES_EXPORTER$|SDK_DISABLED$|(EXPERIMENTAL_)?CONFIG_FILE$)/;
/** ReleaseConfig.traces_to of a release made now with these variables: none without a place that keeps traces. */
export const tracesTo = (env: Record<string, unknown> | null | undefined): { traces_to?: string } =>
  (telemetryOn() && !Object.keys(env ?? {}).some((k) => OWN.test(k)) ? { traces_to: `${publicApiUrl().replace(/\/+$/, '')}/v1/otlp/v1/traces` } : {});
