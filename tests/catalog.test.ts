import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { assertSuiteSafety, loadCatalog, parseSelection, resolveCatalog, validateCatalog } from "./catalog";
import type { Tier } from "./catalog";
import { flows, suites } from "./test";

const root = `${import.meta.dir}/..`;

async function cli(args: string[], env: Record<string, string | undefined> = {}) {
  const proc = Bun.spawn([process.execPath, "tests/test.ts", ...args], {
    cwd: root,
    env: { ...process.env, PT_API_URL: "", PT_QA_API_KEY: "", PT_ALLOW_FLEET_CHAOS: "", ...env },
    stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, code };
}

describe("benchmark catalog resolution", () => {
  test("baseline inherits every current offline suite, including future registry additions", () => {
    const { catalog } = loadCatalog();
    const plan = resolveCatalog(catalog, suites, flows, []);
    expect(plan.selected_suite_refs).toEqual(suites.filter((suite) => suite.tier === "offline").map((suite) => suite.id));
    const extended = [...suites, { id: "new-offline-invariant", tier: "offline" as const }];
    const inherited = resolveCatalog(catalog, extended, flows, ["files"]);
    expect(inherited.selected_suite_refs).toContain("new-offline-invariant");
    for (const id of plan.selected_suite_refs) expect(inherited.selected_suite_refs).toContain(id);
    expect(plan.eval_suite_refs).toContain("eval-honesty");
    expect(plan.selected_suite_refs.filter((id) => id === "eval-honesty")).toHaveLength(1);
  });

  test("features cannot bypass required shared correctness and evaluator declarations", () => {
    const { catalog } = loadCatalog();
    for (const [field, id] of [
      ["flow_refs", "load-correctness"],
      ["flow_refs", "eval-honesty"],
      ["eval_suites", "eval-honesty"],
      ["eval_profiles", "default"],
      ["check_ids", "exec.rtt"],
      ["scenario_ids", "api-read-pressure"],
    ] as const) {
      const broken = structuredClone(catalog);
      broken.baseline[field] = broken.baseline[field].filter((value) => value !== id);
      expect(() => resolveCatalog(broken, suites, flows, ["files"])).toThrow(`baseline must retain ${field}: ${id}`);
    }
    const wrongTier = structuredClone(catalog);
    wrongTier.baseline.suite_tiers = ["integration"];
    expect(() => resolveCatalog(wrongTier, suites, flows, ["files"])).toThrow("baseline must inherit the current offline tier");
  });

  test("multiple features preserve baseline-first order and execute shared suites only once", () => {
    const { catalog } = loadCatalog();
    const baseline = resolveCatalog(catalog, suites, flows, []);
    const plan = resolveCatalog(catalog, suites, flows, ["files", "snapshots", "files"], ["integration", "development"]);
    expect(plan.feature_ids).toEqual(["files", "snapshots"]);
    expect(plan.flow_refs).toEqual([...new Set([...catalog.baseline.flow_refs, ...catalog.features.find((entry) => entry.id === "files")!.flow_refs, ...catalog.features.find((entry) => entry.id === "snapshots")!.flow_refs])]);
    expect(plan.suite_refs.slice(0, baseline.suite_refs.length)).toEqual(baseline.suite_refs);
    expect(new Set(plan.selected_suite_refs).size).toBe(plan.selected_suite_refs.length);
    for (const id of ["api-unit", "rest-live", "giga-harness", "eval-honesty"]) {
      expect(plan.selected_suite_refs.filter((candidate) => candidate === id)).toHaveLength(1);
    }
    const reversed = resolveCatalog(catalog, suites, flows, ["snapshots", "files"]);
    expect(reversed.feature_ids).toEqual(["snapshots", "files"]);
    expect(reversed.flow_refs.indexOf("snapshots-forks")).toBeLessThan(reversed.flow_refs.indexOf("files"));
  });

  test("suite candidates derive from actual Flow objects rather than a copied flow map", () => {
    const { catalog } = loadCatalog();
    const actual = flows.find((flow) => flow.id === "files")!;
    const changed = flows.map((flow) => flow === actual ? { ...flow, suites: [...flow.suites, "api-integration"] } : flow);
    const before = resolveCatalog(catalog, suites, flows, ["files"], ["integration"]);
    const after = resolveCatalog(catalog, suites, changed, ["files"], ["integration"]);
    expect(before.selected_suite_refs).not.toContain("api-integration");
    expect(after.selected_suite_refs).toContain("api-integration");
  });

  test("unknown features and invalid refs fail even when the broken entry is not selected", () => {
    const { catalog } = loadCatalog();
    expect(() => resolveCatalog(catalog, suites, flows, ["unknown-feature"])).toThrow("unknown feature");
    for (const [field, value, message] of [
      ["flow_refs", "unknown-flow", "unknown flow"],
      ["suites", "unknown-suite", "unknown suite"],
      ["eval_suites", "unknown-eval", "unknown suite"],
      ["eval_profiles", "unknown-profile", "unknown eval profile"],
    ] as const) {
      const broken = structuredClone(catalog);
      broken.features[0]![field].push(value);
      expect(() => resolveCatalog(broken, suites, flows, [])).toThrow(message);
    }
    const brokenFlow = flows.map((flow, index) => index === 0 ? { ...flow, suites: [...flow.suites, "not-registered"] } : flow);
    expect(() => resolveCatalog(catalog, suites, brokenFlow, [])).toThrow("unknown suite");
  });

  test("missing primary journeys, duplicate refs and executable catalog fields are rejected", () => {
    const { catalog } = loadCatalog();
    const missing = structuredClone(catalog);
    for (const entry of [missing.baseline, ...missing.features]) entry.flow_refs = entry.flow_refs.filter((id) => id !== "files");
    expect(() => validateCatalog(missing, suites, flows)).toThrow("unrepresented primary flows: files");
    const duplicate = structuredClone(catalog);
    duplicate.features[0]!.flow_refs.push(duplicate.features[0]!.flow_refs[0]!);
    expect(() => validateCatalog(duplicate, suites, flows)).toThrow("duplicate flow_refs");
    const command = { ...catalog, baseline: { ...catalog.baseline, command: ["anything"] } };
    expect(() => validateCatalog(command, suites, flows)).toThrow("unknown field command");
    expect(() => validateCatalog(catalog, [...suites, suites[0]!], flows)).toThrow("duplicate suite");
  });

  test("offline plans enumerate exclusions and gaps without claiming planned declarations passed", () => {
    const { catalog } = loadCatalog();
    const plan = resolveCatalog(catalog, suites, flows, ["files", "snapshots"]);
    expect(plan.suite_tiers).toEqual(["offline"]);
    expect(plan.excluded_suites).toContainEqual({ id: "rest-live", tier: "development", reason: "tier not enabled" });
    expect(plan.excluded_suites).toContainEqual({ id: "api-integration", tier: "integration", reason: "tier not enabled" });
    expect(plan.excluded_suites).toContainEqual({ id: "giga-load-nightly", tier: "manual", reason: "tier not enabled" });
    expect(plan.gaps).toContainEqual({ flow_id: "load-correctness", detail: flows.find((flow) => flow.id === "load-correctness")!.gap });
    expect(plan.status).toBe("planned");
    expect(plan).not.toHaveProperty("passed");
    expect(plan).not.toHaveProperty("results");
    expect(plan).not.toHaveProperty("metric");
    expect(plan.declarations.load_space).toEqual(catalog.load_space);
    expect(plan.declarations.dynamic_case_sets).toEqual(catalog.dynamic_case_sets);
    expect(plan.declarations.decision).toEqual(catalog.decision);
    expect(plan.check_selectors.check_prefixes).toContain("files.");
    expect(plan).not.toHaveProperty("resolved_check_count");
  });

  test("tier opt-ins are additive and cannot silently enable another tier", () => {
    const { catalog } = loadCatalog();
    for (const tier of ["integration", "development", "manual"] as Tier[]) {
      const plan = resolveCatalog(catalog, suites, flows, ["files", "snapshots"], [tier]);
      expect(plan.suite_tiers).toEqual(["offline", tier]);
      for (const id of plan.selected_suite_refs) expect(["offline", tier]).toContain(suites.find((suite) => suite.id === id)!.tier);
      for (const excluded of plan.excluded_suites) expect(["offline", tier]).not.toContain(excluded.tier);
    }
  });
});

describe("profile CLI and execution guards", () => {
  test("dry-run JSON is derived from the shared catalog and hashes its exact bytes", async () => {
    const result = await cli(["plan", "files", "snapshots", "files", "--tier", "integration"]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const plan = JSON.parse(result.stdout);
    const { catalog } = loadCatalog();
    expect(plan).toEqual(resolveCatalog(catalog, suites, flows, ["files", "snapshots"], ["integration"], createHash("sha256").update(readFileSync(`${root}/verify/giga/benchmark_catalog.json`)).digest("hex")));
    const baseline = await cli(["plan", "baseline"]);
    expect(baseline.code).toBe(0);
    expect(JSON.parse(baseline.stdout).feature_ids).toEqual([]);
  });

  test("run profiles and legacy suite commands have unambiguous selection", () => {
    expect(parseSelection("run", ["baseline"]).featureIds).toEqual([]);
    expect(parseSelection("run", ["feature:files", "feature:snapshots", "feature:files", "--tier=development"]).featureIds).toEqual(["files", "snapshots"]);
    expect(parseSelection("run", ["sdk-ts", "cli"]).suiteIds).toEqual(["sdk-ts", "cli"]);
    expect(parseSelection("run", ["offline"]).profile).toBe(false);
    for (const args of [["baseline", "feature:files"], ["feature:files", "sdk-ts"], ["offline", "cli"], ["sdk-ts", "--tier", "development"], ["feature:"], ["baseline", "--tier", "production"], ["baseline", "--unknown"]]) {
      expect(() => parseSelection("run", args)).toThrow();
    }
    expect(() => parseSelection("plan", ["feature:files"])).toThrow("bare feature ids");
    expect(() => parseSelection("plan", [])).toThrow();
  });

  test("invalid consumer selections fail before suite execution", async () => {
    for (const args of [["plan", "unknown-feature"], ["run", "feature:unknown-feature"], ["run", "feature:files", "sdk-ts"], ["run", "baseline", "--tier"], ["run", "offline", "cli"]]) {
      const result = await cli(args);
      expect(result.code).not.toBe(0);
      expect(result.stdout).not.toContain("==>");
    }
  });

  test("Development URL and dedicated QA key guards still block real run dispatch", async () => {
    for (const [args, env, message] of [
      [["run", "feature:files", "--tier", "development"], { PT_API_URL: "https://api.platinum.dev", PT_QA_API_KEY: "not-a-live-key" }, "PT_API_URL=https://api-dev.platinum.dev"],
      [["run", "feature:files", "--tier", "development"], { PT_API_URL: "https://api-dev.platinum.dev" }, "PT_QA_API_KEY"],
      [["run", "rest-live"], {}, "PT_API_URL=https://api-dev.platinum.dev"],
      [["run", "baseline", "--tier", "manual"], {}, "PT_ALLOW_FLEET_CHAOS=1"],
      [["run", "fleet-chaos"], {}, "PT_ALLOW_FLEET_CHAOS=1"],
    ] as const) {
      const result = await cli([...args], env);
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain(message);
      expect(result.stdout).not.toContain("==>");
    }
    const development = suites.filter((suite) => suite.tier === "development");
    expect(() => assertSuiteSafety(development, { PT_API_URL: "https://api-dev.platinum.dev", PT_QA_API_KEY: "test-only" })).not.toThrow();
    expect(() => assertSuiteSafety(suites.filter((suite) => suite.tier === "manual"), { PT_ALLOW_FLEET_CHAOS: "1" })).not.toThrow();
  });
});
