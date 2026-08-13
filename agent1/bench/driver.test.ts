import { describe, expect, test } from "bun:test";
import { Hist } from "./hdr.ts";
import { assessRecovery, errorKind, type StageResult } from "./driver.ts";

function stageResult(opts: { goodput: number; p99: number; launched?: number; completed?: number; errors?: number }): StageResult {
  const hist = new Hist();
  const completed = opts.completed ?? 100;
  for (let i = 0; i < completed; i++) hist.record(opts.p99);
  const errors = opts.errors ?? 0;
  for (let i = 0; i < errors; i++) hist.recordError();
  return {
    rate: 8,
    durationSec: 12,
    launched: opts.launched ?? completed + errors,
    completed,
    errors,
    errorKinds: errors ? { http_503: errors } : {},
    goodput: opts.goodput,
    maxInflight: 8,
    lat: hist.summary(),
    hist,
  };
}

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

describe("saturation recovery invariant", () => {
  const baseline = stageResult({ goodput: 8, p99: 1000 });

  test("requires tail latency, goodput, and error rate to all return to baseline", () => {
    expect(assessRecovery(baseline, stageResult({ goodput: 6.1, p99: 1240 }), 0.25)).toMatchObject({ recovered: true, failures: [] });
    expect(assessRecovery(baseline, stageResult({ goodput: 6.1, p99: 1260 }), 0.25)).toMatchObject({ recovered: false, failures: ["p99"] });
    expect(assessRecovery(baseline, stageResult({ goodput: 5.9, p99: 1240 }), 0.25)).toMatchObject({ recovered: false, failures: ["goodput"] });
    expect(assessRecovery(baseline, stageResult({ goodput: 6.1, p99: 1240, completed: 99, errors: 1 }), 0.25)).toMatchObject({ recovered: false, failures: ["error_rate"] });
  });

  test("never treats a zero-completion window as recovered", () => {
    expect(assessRecovery(baseline, stageResult({ goodput: 0, p99: 0, completed: 0, launched: 100, errors: 100 }), 0.25)).toMatchObject({
      recovered: false,
      failures: ["p99", "goodput", "error_rate"],
    });
  });
});
