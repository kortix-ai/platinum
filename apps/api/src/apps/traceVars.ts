// What an app's VM is told so that the OpenTelemetry SDK in it, if it has one,
// sends its traces here (api/otlp.ts). Only traces: its metrics and logs go on
// where they went, and our key never travels with them.
//
// An app that says itself where its traces go is told nothing: the variable
// for traces wins over the general one, so ours would take them from there.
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

const OWN = /^OTEL_(EXPORTER_OTLP_ENDPOINT$|EXPORTER_OTLP_TRACES_|TRACES_EXPORTER$)/;

/** ReleaseConfig.traces_to of a release made now with these variables. */
export const tracesTo = (env: Record<string, unknown> | null | undefined): { traces_to?: string } =>
  (telemetryOn() && !Object.keys(env ?? {}).some((k) => OWN.test(k)) ? { traces_to: `${publicApiUrl().replace(/\/+$/, '')}/v1/otlp/v1/traces` } : {});
