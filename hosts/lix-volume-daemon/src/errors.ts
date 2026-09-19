/**
 * Error envelope shared by every lixvold route.
 *
 * Every failure the daemon returns is explicit. There are no silent no-ops and no
 * operation that reports success without having performed it.
 */
export class LixvolError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "LixvolError";
    this.status = status;
    this.code = code;
    this.details = details;
  }

  toBody(): Record<string, unknown> {
    return { error: this.message, code: this.code, ...this.details };
  }

  static badRequest(message: string, details: Record<string, unknown> = {}): LixvolError {
    return new LixvolError(400, "lix_invalid_request", message, details);
  }

  static unauthorized(): LixvolError {
    return new LixvolError(401, "lix_unauthorized", "a valid bearer token is required");
  }

  /**
   * Used for both "no such volume" and "this org does not own that volume".
   * The two are deliberately indistinguishable so the API never leaks the
   * existence of another tenant's volume.
   */
  static notFound(message = "volume not found"): LixvolError {
    return new LixvolError(404, "lix_not_found", message);
  }

  static conflict(code: string, message: string, details: Record<string, unknown> = {}): LixvolError {
    return new LixvolError(409, code, message, details);
  }

  /**
   * The protocol requires that an operation Lix cannot perform is refused with the
   * verbatim limitation, never silently ignored.
   */
  static unsupported(operation: string, reason: string): LixvolError {
    return new LixvolError(
      409,
      "lix_unsupported_operation",
      `operation '${operation}' is not supported by the Lix volume backend`,
      { operation, reason },
    );
  }

  static internal(message: string, details: Record<string, unknown> = {}): LixvolError {
    return new LixvolError(500, "lix_internal_error", message, details);
  }
}

/**
 * A `LixError` thrown by @lix-js/sdk carries a `LIX_*` code string. Node errors carry
 * a `code` too (`EEXIST`, `ENOENT`), so only the Lix namespace is reported as a Lix
 * error: a broken disk is not an engine error.
 */
export function lixErrorCode(error: unknown): string | undefined {
  const code = anyErrorCode(error);
  return code !== undefined && code.startsWith("LIX_") ? code : undefined;
}

/** Any `code` the error carries, Lix or not. Diagnostics only. */
export function anyErrorCode(error: unknown): string | undefined {
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as { code: unknown }).code;
    if (typeof code === "string") return code;
  }
  return undefined;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
