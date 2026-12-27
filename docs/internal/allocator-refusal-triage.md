# Allocator refusals: aggregate incident evidence

KRTX-6169: use this read-only procedure before recommending capacity changes.
This is not authorization to access Production or change containment, quotas,
hosts, allocations, intake or release controls. An authorized Platinum operator
runs the query against the incident's audit database; development agents use
synthetic fixtures only. Do not copy a database credential into a ticket or argv.

## Existing evidence path

`POST /v1/sandboxes` in `apps/api/src/api/sandboxes.ts` records
`sandbox.create.no_capacity` after `scheduler.ts:placementExclusions` and
`capacityShortfall`. Its audit metadata contains the requested shape, region,
pool/fallback, shortfall resource and best-effort excluded-host diagnosis.
Diagnosis is post-refusal, capped at 64 ready hosts and can fail to an empty list;
it is not an authoritative inventory or live VM count. Resume/start and quota
refusals are separate paths: this query does not count them.

The existing `/internal/admin/capacity.json` reader returns at most 50 recent
create refusals from the last hour, with raw org/host details. Do not paste that
response into the incident ticket or treat its sample as the incident total.

## Bounded aggregate read

Set both UTC bounds to the incident window (inclusive start, exclusive end).
Use a read-only role on the authoritative global audit database. The example
is the 2026-12-26 19:00–22:30 UTC incident window. `audit_events` is global and
replicated regionally (`apps/api/src/db/ownership.ts`); query that audit dataset
once per deployment, not once per regional database or control-plane process.
Never add regional-replica results: they overlap and may lag. If separate
independent datasets must be combined, establish non-overlap or deduplicate by
audit event ID before aggregation; this query does not merge datasets.
The transaction is read-only, and the statement timeout bounds an expensive scan.
An error or timeout is missing evidence, never zero refusals.

Only fixed region/resource/cause classes and numeric shape values leave the
query. Pool names, cordon descriptions, host/org IDs, IPs, resource IDs and
arbitrary metadata never appear. Unknown regions/resources/reasons are `other`;
missing diagnosis stays explicit. No synthetic empty buckets are generated.
`refusals` counts audit rows, not customers, attempts, or excluded hosts. A VM of an
app that waits for room is asked for again and again: it counts once, at its first refusal. Each
event contributes exactly once even when several hosts share a cause.

```sql
BEGIN READ ONLY;
SET LOCAL statement_timeout = '10s';
SET LOCAL TIME ZONE 'UTC';
WITH events AS (
  SELECT created_at, metadata
  FROM audit_events
  WHERE action = 'sandbox.create.no_capacity'
    AND created_at >= TIMESTAMPTZ '2026-12-26 19:00:00+00'
    AND created_at <  TIMESTAMPTZ '2026-12-26 22:30:00+00'
), classified AS (
  SELECT date_bin(INTERVAL '15 minutes', created_at,
                  TIMESTAMPTZ '2000-01-01 00:00:00+00') AS bucket_utc,
    CASE WHEN metadata->>'region' IN ('eu-west', 'us-east')
         THEN metadata->>'region'
         WHEN metadata->>'region' IS NULL THEN 'unspecified'
         ELSE 'other' END AS region_class,
    CASE WHEN jsonb_typeof(metadata->'requested'->'cpu') = 'number'
         THEN metadata->'requested'->'cpu' END AS cpu,
    CASE WHEN jsonb_typeof(metadata->'requested'->'ram_mb') = 'number'
         THEN metadata->'requested'->'ram_mb' END AS ram_mb,
    CASE WHEN jsonb_typeof(metadata->'requested'->'disk_gb') = 'number'
         THEN metadata->'requested'->'disk_gb' END AS disk_gb,
    CASE WHEN metadata->>'pool' IS NULL THEN 'general'
         ELSE 'requested' END AS pool_class,
    CASE WHEN metadata->>'pool_fallback' IN ('none', 'any')
         THEN metadata->>'pool_fallback'
         WHEN metadata->>'pool_fallback' IS NULL THEN 'unspecified'
         ELSE 'other' END AS fallback_class,
    CASE WHEN metadata->>'resource' IN
         ('ram', 'cpu', 'disk', 'gpu', 'volume_hosts', 'hosts_unavailable')
         THEN metadata->>'resource'
         WHEN metadata->>'resource' IS NULL THEN 'unknown'
         ELSE 'other' END AS resource_class,
    ARRAY(
      SELECT DISTINCT CASE
        WHEN split_part(h->>'reason', ':', 1) IN
          ('pool_not_requested', 'pool_dedicated', 'cordoned',
           'volume_host_unsupported', 'gpu_type_unsupported',
           'control_plane_cannot_reach_host_rpc', 'heartbeat_stale',
           'cpu_saturated', 'memory_saturated', 'vm_slice_memory_high',
           'disk_saturated', 'load_saturated', 'cpu_allocation_limit',
           'ram_allocation_limit', 'disk_allocation_limit',
           'gpu_allocation_limit', 'disk_commitment_limit')
        THEN split_part(h->>'reason', ':', 1) ELSE 'other' END AS cause
      FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(metadata->'excluded_hosts') = 'array'
             THEN metadata->'excluded_hosts' ELSE '[]'::jsonb END
      ) AS h
      ORDER BY cause
    ) AS excluded_cause_classes
  FROM events
)
SELECT bucket_utc, region_class, cpu, ram_mb, disk_gb, pool_class,
       fallback_class, resource_class, excluded_cause_classes,
       count(*) AS refusals
FROM classified
GROUP BY 1,2,3,4,5,6,7,8,9
ORDER BY 1,2,3,4,5,6,7,8,9;
COMMIT;
```

An empty `excluded_cause_classes` means no recorded diagnosis, not no excluded
hosts. A cause set describes an event's recorded exclusions; do not sum it as
host counts or interpret it as the scheduler's transactional decision. Numeric
shape values are reported as requested, not converted to eligible headroom.

## Operator handback and recovery

Return these aggregates alongside time-aligned **aggregate** evidence for:

- eligible headroom and effective allocation/reservation limits by region and
  affected shape/pool class, including heartbeat, cordon and reachability gates;
- allocated counters versus authoritative live workloads and org quota limits;
- stop/release/reconciliation backlog, and explanations of over-total RAM
  counters (intended overcommit, accounting drift, or active workload);
- deploy/host-roll overlap, without assuming correlation proves causality.

Current inventory cannot reconstruct missing historical snapshots. Fleet-wide
free RAM, public status green, and an empty org-scoped audit response do not
prove that an affected shape could place. Keep operator-owned containment
unchanged until evidence supports a specific action. Any proposed capacity
increment must name scope, duration, cost, risk, verification and rollback.

Recovery requires representative customer and internal create **and resume**
success in affected cohorts, verified eligible headroom, and typed-refusal rates
at the established baseline for two complete 15-minute buckets, including no
outside-workspace refusals. This create-only query cannot prove that on its own.
Keep retry/scoreboard work separate. No Production recovery is claimed here.
