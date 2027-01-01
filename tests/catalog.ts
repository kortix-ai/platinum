import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export type Tier = "offline" | "integration" | "development" | "manual";
export type CatalogSuite = { id: string; tier: Tier };
export type CatalogFlow = { id: string; suites: string[]; gap?: string };
type Entry = {
  id: string; name: string; description: string;
  flow_refs: string[]; suites: string[]; eval_suites: string[]; eval_profiles: string[];
  check_ids: string[]; check_prefixes: string[]; scenario_ids: string[]; limitations: string[];
  suite_tiers?: Tier[];
};
export type Catalog = {
  schema_version: 1; baseline: Entry; features: Entry[];
  load_space: { id: string; minimum_payloads: number };
  dynamic_case_sets: { id: string; minimum_cases: number }[];
  decision: { id: string; required_case_set: string; required_load_ids: string[]; metric: string; minimum_samples_per_load: number; journey_id: string; fixed_duration_s: number };
};
export const tiers: Tier[] = ["offline", "integration", "development", "manual"];
const stable = <T>(values: T[]): T[] => [...new Set(values)];
const reject = (message: string): never => { throw new Error(`benchmark catalog: ${message}`); };

export function loadCatalog(path = `${import.meta.dir}/../verify/giga/benchmark_catalog.json`) {
  const bytes = readFileSync(path);
  return { catalog: JSON.parse(bytes.toString("utf8")) as Catalog, catalog_sha256: createHash("sha256").update(bytes).digest("hex") };
}

export function validateCatalog(catalog: Catalog, suites: CatalogSuite[], flows: CatalogFlow[]) {
  if (catalog?.schema_version !== 1 || !catalog.baseline || !Array.isArray(catalog.features)) reject("expected schema_version 1, baseline and features");
  for (const field of Object.keys(catalog)) {
    if (!["schema_version", "baseline", "features", "load_space", "dynamic_case_sets", "decision"].includes(field)) reject(`unknown catalog field ${field}`);
  }
  if (catalog.baseline.id !== "baseline") reject("baseline id must be baseline");
  const suiteIds = new Set<string>();
  for (const suite of suites) {
    if (suiteIds.has(suite.id)) reject(`duplicate suite ${suite.id}`);
    if (!tiers.includes(suite.tier)) reject(`unknown suite tier ${suite.tier}`);
    suiteIds.add(suite.id);
  }
  const flowIds = new Set<string>();
  for (const flow of flows) {
    if (flowIds.has(flow.id)) reject(`duplicate flow ${flow.id}`);
    flowIds.add(flow.id);
    for (const id of flow.suites) if (!suiteIds.has(id)) reject(`${flow.id}: unknown suite ${id}`);
  }
  const represented = new Set<string>();
  const ids = new Set<string>();
  const arrays = ["flow_refs", "suites", "eval_suites", "eval_profiles", "check_ids", "check_prefixes", "scenario_ids", "limitations"] as const;
  for (const entry of [catalog.baseline, ...catalog.features]) {
    if (typeof entry?.id !== "string" || !entry.id || ids.has(entry.id)) reject(`invalid or duplicate entry ${entry?.id}`);
    ids.add(entry.id);
    for (const field of Object.keys(entry)) {
      if (!["id", "name", "description", ...arrays, "suite_tiers"].includes(field)) reject(`${entry.id}: unknown field ${field}`);
    }
    for (const field of ["name", "description"] as const) if (typeof entry[field] !== "string" || !entry[field]) reject(`${entry.id}: missing ${field}`);
    for (const field of arrays) {
      const values = entry[field];
      if (!Array.isArray(values) || values.some((value) => typeof value !== "string" || !value.trim())) reject(`${entry.id}: invalid ${field}`);
      if (new Set(values).size !== values.length) reject(`${entry.id}: duplicate ${field}`);
    }
    if (entry !== catalog.baseline && entry.suite_tiers !== undefined) reject(`${entry.id}: only baseline declares suite_tiers`);
    for (const id of entry.flow_refs) {
      if (!flowIds.has(id)) reject(`${entry.id}: unknown flow ${id}`);
      represented.add(id);
    }
    for (const id of [...entry.suites, ...entry.eval_suites]) if (!suiteIds.has(id)) reject(`${entry.id}: unknown suite ${id}`);
    for (const profile of entry.eval_profiles) if (profile !== "default") reject(`${entry.id}: unknown eval profile ${profile}`);
  }
  if (!Array.isArray(catalog.baseline.suite_tiers) || catalog.baseline.suite_tiers.length !== 1 || catalog.baseline.suite_tiers[0] !== "offline") reject("baseline must inherit the current offline tier");
  for (const [field, required] of [
    ["flow_refs", ["load-correctness", "eval-honesty"]],
    ["eval_suites", ["eval-honesty"]],
    ["eval_profiles", ["default"]],
    ["check_ids", ["exec.rtt"]],
    ["scenario_ids", ["api-read-pressure"]],
  ] as const) {
    for (const id of required) if (!catalog.baseline[field].includes(id)) reject(`baseline must retain ${field}: ${id}`);
  }
  const missing = [...flowIds].filter((id) => !represented.has(id));
  if (missing.length) reject(`unrepresented primary flows: ${missing.join(", ")}`);
  if (!catalog.load_space?.id || !Number.isInteger(catalog.load_space.minimum_payloads) || catalog.load_space.minimum_payloads < 10001) reject("invalid load_space declaration");
  if (!Array.isArray(catalog.dynamic_case_sets) || !catalog.dynamic_case_sets.length) reject("missing dynamic_case_sets declaration");
  const caseSets = new Set<string>();
  for (const item of catalog.dynamic_case_sets) {
    if (!item.id || caseSets.has(item.id) || !Number.isInteger(item.minimum_cases) || item.minimum_cases < 500) reject("invalid dynamic case set declaration");
    caseSets.add(item.id);
  }
  const decision = catalog.decision;
  if (decision?.id !== "correctness-first-tail-v1" || !caseSets.has(decision.required_case_set) || decision.metric !== "worst_verified_journey_p95_ratio" || !Number.isInteger(decision.minimum_samples_per_load) || decision.minimum_samples_per_load < 20 || decision.journey_id !== "W1" || decision.fixed_duration_s !== 1800 || !Array.isArray(decision.required_load_ids) || decision.required_load_ids.length !== 8 || decision.required_load_ids.some((id) => typeof id !== "string" || !id) || stable(decision.required_load_ids).length !== decision.required_load_ids.length) reject("invalid decision declaration");
}

export function resolveCatalog(catalog: Catalog, suites: CatalogSuite[], flows: CatalogFlow[], featureIds: string[], additionalTiers: Tier[] = [], catalog_sha256?: string) {
  validateCatalog(catalog, suites, flows);
  for (const tier of additionalTiers) if (!tiers.includes(tier)) reject(`unknown tier ${tier}`);
  const feature_ids = stable(featureIds);
  const entries = [catalog.baseline, ...feature_ids.map((id) => catalog.features.find((entry) => entry.id === id) ?? reject(`unknown feature ${id}`))];
  const refs = (key: "flow_refs" | "eval_suites" | "eval_profiles" | "check_ids" | "check_prefixes" | "scenario_ids" | "limitations") => stable(entries.flatMap((entry) => entry[key]));
  const flow_refs = refs("flow_refs");
  const suite_tiers = stable([...(catalog.baseline.suite_tiers ?? []), ...additionalTiers]);
  const eval_suite_refs = refs("eval_suites");
  const suite_refs = stable(entries.flatMap((entry) => [
    ...(entry === catalog.baseline ? suites.filter((suite) => catalog.baseline.suite_tiers!.includes(suite.tier)).map((suite) => suite.id) : []),
    ...entry.suites,
    ...entry.flow_refs.flatMap((id) => flows.find((flow) => flow.id === id)!.suites),
    ...entry.eval_suites,
  ]));
  const selected_suite_refs = suite_refs.filter((id) => suite_tiers.includes(suites.find((suite) => suite.id === id)!.tier));
  const excluded_suites = suite_refs.filter((id) => !selected_suite_refs.includes(id)).map((id) => ({ id, tier: suites.find((suite) => suite.id === id)!.tier, reason: "tier not enabled" }));
  return {
    schema_version: 1, catalog_sha256, baseline_id: "baseline", feature_ids, status: "planned", flow_refs, suite_tiers,
    suite_refs, selected_suite_refs, excluded_suites, eval_suite_refs, eval_profiles: refs("eval_profiles"),
    check_selectors: { check_ids: refs("check_ids"), check_prefixes: refs("check_prefixes"), expansion: "not resolved by the TypeScript runner" },
    scenario_ids: refs("scenario_ids"), limitations: refs("limitations"),
    gaps: flow_refs.flatMap((id) => { const flow = flows.find((flow) => flow.id === id)!; return flow.gap ? [{ flow_id: id, detail: flow.gap }] : []; }),
    declarations: { load_space: catalog.load_space, dynamic_case_sets: catalog.dynamic_case_sets, decision: catalog.decision },
    evidence: "Selection and scale declarations only; no suite, load payload or dynamic case is certified by this plan.",
  };
}

export function parseSelection(command: "plan" | "run", args: string[]) {
  const selectors: string[] = [];
  const additionalTiers: Tier[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--tier" || arg.startsWith("--tier=")) {
      const tier = arg === "--tier" ? args[++index] : arg.slice(7);
      if (!tier || !tiers.includes(tier as Tier)) reject(`--tier requires ${tiers.join("| ")}`);
      additionalTiers.push(tier as Tier);
    } else if (arg.startsWith("-")) reject(`unknown flag ${arg}`);
    else selectors.push(arg);
  }
  if (!selectors.length) reject(`${command} requires baseline or ${command === "plan" ? "feature ids" : "suite ids / feature:<id>"}`);
  const profile = command === "plan" || selectors.some((id) => id === "baseline" || id.startsWith("feature:"));
  if (!profile) {
    if (additionalTiers.length) reject("--tier is only supported for catalog profiles; explicit suites already select their own tier");
    if (selectors.includes("offline") && (selectors.length !== 1 || selectors[0] !== "offline")) reject("offline cannot be mixed with suite ids");
    return { profile: false as const, suiteIds: selectors, featureIds: [], additionalTiers: [] };
  }
  if (selectors.includes("baseline") && selectors.length !== 1) reject("baseline cannot be mixed with other selectors; features inherit baseline automatically");
  const featureIds = selectors[0] === "baseline" ? [] : selectors.map((id) => {
    if (command === "run" && !id.startsWith("feature:")) reject("catalog profiles cannot be mixed with explicit suite ids");
    if (command === "plan" && id.startsWith("feature:")) reject("plan takes bare feature ids, not feature:<id>");
    const feature = command === "run" ? id.slice(8) : id;
    if (!feature) reject("feature:<id> requires an id");
    return feature;
  });
  return { profile: true as const, suiteIds: [], featureIds: stable(featureIds), additionalTiers: stable(additionalTiers) };
}

export function assertSuiteSafety(selected: CatalogSuite[], env: Record<string, string | undefined>) {
  if (selected.some((suite) => suite.tier === "development")) {
    if (env.PT_API_URL !== "https://api-dev.platinum.dev") throw new Error("development suites require PT_API_URL=https://api-dev.platinum.dev");
    if (!env.PT_QA_API_KEY) throw new Error("development suites require PT_QA_API_KEY; personal CLI profiles are forbidden");
  }
  if (selected.some((suite) => suite.tier === "manual") && env.PT_ALLOW_FLEET_CHAOS !== "1") throw new Error("manual fleet suites require PT_ALLOW_FLEET_CHAOS=1");
}
