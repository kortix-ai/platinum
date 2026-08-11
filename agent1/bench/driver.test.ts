import { describe, expect, test } from "bun:test";
import { errorKind } from "./driver.ts";

describe("benchmark failure taxonomy", () => {
  test("preserves exact HTTP status codes", () => {
    expect(errorKind(Object.assign(new Error("Cloudflare handshake failed"), { status: 525 }))).toBe("http_525");
    expect(errorKind(Object.assign(new Error("capacity refused"), { status: 503 }))).toBe("http_503");
  });

  test("classifies transport failures without exploding cardinality", () => {
    expect(errorKind(new DOMException("The operation timed out", "TimeoutError"))).toBe("timeout");
    expect(errorKind(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } }))).toBe("network");
    expect(errorKind(new Error("unexpected application failure"))).toBe("unknown");
  });
});
