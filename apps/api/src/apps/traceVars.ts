// What an app's VM is told so that the OpenTelemetry SDK in it, if it has one,
// sends its traces here (api/otlp.ts). Only traces: its metrics and logs go on
// where they went, and our key never travels with them.
import { TRACE_TOKEN_HEADER, traceToken } from './traceToken';

/** The variables of the VM of this row, for a release that sends its traces to `url`. */
export const traceVars = (url: string, vmId: string): Record<string, string> => ({
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: url,
  OTEL_EXPORTER_OTLP_TRACES_HEADERS: `${TRACE_TOKEN_HEADER}=${traceToken(vmId)}`,
  OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: 'http/protobuf',
  OTEL_EXPORTER_OTLP_TRACES_COMPRESSION: 'gzip',
});
