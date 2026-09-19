/**
 * Minimal structured logging.
 *
 * An unexpected failure in an experimental backend that leaves no trace is the worst
 * possible outcome, so every 5xx is logged with the volume and the operation. Nothing
 * that could carry a secret or file content is ever logged: no headers, no bodies, no
 * tokens, no paths beyond the operation route.
 */
import { anyErrorCode } from "./errors.js";

export type LogContext = {
  operation: string;
  orgId?: string;
  volumeId?: string;
};

function field(name: string, value: string | undefined): string {
  return value === undefined ? "" : ` ${name}=${JSON.stringify(value)}`;
}

export function logFailure(context: LogContext, status: number, code: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  const stack = error instanceof Error ? error.stack : undefined;
  const errorCode = anyErrorCode(error);
  console.error(
    `[lixvold] ERROR status=${status} code=${code}` +
      field("err_code", errorCode) +
      field("op", context.operation) +
      field("org", context.orgId) +
      field("volume", context.volumeId) +
      ` message=${JSON.stringify(message)}`,
  );
  if (stack) console.error(stack);
}

/**
 * A 5xx the daemon returned deliberately: a dependency failed (502) or a barrier
 * honestly ran out of time (504). One line, no stack — these are the API working, and
 * burying the real faults under their stacks would defeat the point.
 */
export function logRefusal(context: LogContext, status: number, code: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  console.warn(
    `[lixvold] REFUSED status=${status} code=${code}` +
      field("op", context.operation) +
      field("org", context.orgId) +
      field("volume", context.volumeId) +
      ` message=${JSON.stringify(message)}`,
  );
}

export function logNotice(context: LogContext, message: string): void {
  console.warn(
    `[lixvold] ${message}` +
      field("op", context.operation) +
      field("org", context.orgId) +
      field("volume", context.volumeId),
  );
}
