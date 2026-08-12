import { describe, expect, test } from "bun:test";
import { causalOomTimings } from "./oomContainment.ts";

describe("H3 causal timing split", () => {
  test("separates allocator-to-OOM from OOM-to-terminal without changing end-to-end time", () => {
    expect(causalOomTimings(1_000, 1_300, 13_800, 14_100)).toEqual({
      faultToAllocatorSec: 0.3,
      allocatorToOomSec: 12.5,
      oomToTerminalStateSec: 0.3,
      victimConvergenceSec: 13.1,
    });
  });

  test("fails closed when a causal observation is missing or arrives out of order", () => {
    expect(causalOomTimings(1_000, null, null, null)).toEqual({
      faultToAllocatorSec: null,
      allocatorToOomSec: null,
      oomToTerminalStateSec: null,
      victimConvergenceSec: null,
    });
    expect(causalOomTimings(1_000, 1_300, 1_200, 1_400).allocatorToOomSec).toBeNull();
  });
});
