import postgres from "/Users/vukasinkubet/dev/platinum-purge-parent-fk/apps/api/node_modules/postgres";
import { makeOrg, makeTemplate } from "/Users/vukasinkubet/dev/platinum-purge-parent-fk/apps/api/src/test/factories";
import { capturePhaseStats } from "/proof/stats.mjs";
const root = "/Users/vukasinkubet/dev/platinum-purge-parent-fk", proof = "/proof";
const url = "postgres://postgres@pt-pfkd-pg/";
const mk = (db, max = 4) => postgres(url + db, { max, prepare: false, onnotice: () => {}, connection: { application_name: "pfk-owned-producer" } });
const admin = mk("postgres", 1);
const mode = process.argv[2];
const assert = (v, msg) => {
  if (!v)
    throw Error(msg);
};
const canonical = (v) => JSON.stringify(v);
const save = async (name, v) => Bun.write(`${proof}/${name}.json`, JSON.stringify(v, null, 2));
const query = (await Bun.file(proof + "/production-query-audit154.json").json()).captured[0];
const eligible = [...Array.from({ length: 16 }, (_, i) => `pfk-${i + 1}`), "pfk-user31", "pfk-system91", "pfk-archived31"].sort();
async function snapshot(pg) {
  const counts = await pg`SELECT count(*)::int n,md5(string_agg(md5(s::text),'' ORDER BY id)) digest FROM sandboxes s`;
  return { counts, children: await pg`SELECT * FROM sandboxes WHERE id LIKE 'pfk-child-%' OR id LIKE 'pfk-foreign-%' ORDER BY id`, special: await pg`SELECT * FROM sandboxes WHERE id LIKE 'pfk-%' AND id !~ '^pfk-[0-9]+$' ORDER BY id`, audit: await pg`SELECT * FROM sandbox_deletions ORDER BY id` };
}
async function clone(name, strategy) {
  assert(strategy === "WAL_LOG" || strategy === "FILE_COPY", "unsupported diagnostic strategy");
  await admin.unsafe(`CREATE DATABASE "${name}" TEMPLATE pfkd_template STRATEGY ${strategy}`);
}
async function destroy(name) {
  await admin.unsafe(`DROP DATABASE "${name}"`);
  const rows = await admin`SELECT datname FROM pg_database WHERE datname=${name}`;
  assert(rows.length === 0, "database remains " + name);
  return { name, absent: true };
}
async function check(pg, verify, returned, pre) {
  const ids = returned.map((r) => r.id).sort();
  assert(canonical(ids) === canonical(eligible), "purge returned identities " + canonical(ids));
  const absent = await verify`SELECT id FROM sandboxes WHERE id=ANY(${eligible})`;
  assert(absent.length === 0, "deleted identities remain");
  const children = await verify`SELECT * FROM sandboxes WHERE id LIKE 'pfk-child-%' OR id LIKE 'pfk-foreign-%' ORDER BY id`;
  const expected = pre.children.map((r) => ({ ...r, parent_id: r.id.startsWith("pfk-child-") ? null : r.parent_id }));
  assert(canonical(children) === canonical(expected), "child/foreign row mismatch");
  const retained = await verify`SELECT * FROM sandboxes WHERE id IN ('pfk-system45','pfk-young29') ORDER BY id`;
  assert(canonical(retained) === canonical(pre.special.filter((r) => ["pfk-system45", "pfk-young29"].includes(r.id))), "30/90d retention changed");
  const audit = await verify`SELECT * FROM sandbox_deletions ORDER BY id`;
  const old = audit.filter((r) => !r.hard_deleted), hard = audit.filter((r) => r.hard_deleted);
  assert(canonical(old) === canonical(pre.audit), "existing audit identities changed");
  assert(canonical(hard.map((r) => r.sandbox_id).sort()) === canonical(eligible), "hard audit identity mismatch");
  const preimages = await Bun.file(proof + "/baseline-state-audit154-preimages.json").json();
  for (const r of returned) {
    const original = preimages.find((x) => x.id === r.id);
    for (const key of Object.keys(r))
      assert(canonical(r[key]) === canonical(original[key]), "return storage identity " + r.id + ":" + key);
  }
  for (const r of hard) {
    const original = preimages.find((x) => x.id === r.sandbox_id);
    for (const key of ["org_id", "error_message", "backup_s3_key", "backup_s3_bucket", "archive_s3_key", "archive_s3_bucket", "snap_refs_rootfs_key", "snap_refs_mem_key", "snap_refs_sidecar_key", "snap_refs_descriptor_key", "snap_refs_bucket"])
      assert(canonical(r[key]) === canonical(original[key]), "audit preimage " + r.sandbox_id + ":" + key);
    assert(r.prev_state === original.state && r.new_state === null, "audit state mismatch");
    assert(canonical(r.deleted_at) === canonical(original.deleted_at), "audit tombstone identity mismatch");
    assert(r.had_backup === (original.backup_s3_key !== null && original.backup_state === "completed"), "audit backup preimage mismatch");
  }
  return { ids, absent, children, retained, audit };
}
if (mode === "setup") {
  const pg = mk("pfkd_template");
  await makeOrg(pg, { id: "pfk-target" });
  await makeOrg(pg, { id: "pfk-foreign" });
  await makeTemplate(pg, { id: "pfk-template" });
  await pg.unsafe(`INSERT INTO sandboxes(id,org_id,template_id,state,cpu,ram_mb,disk_gb,deleted_at,metadata) SELECT 'pfk-'||i,CASE WHEN i%3=0 THEN 'pfk-foreign' ELSE 'pfk-target' END,'pfk-template','stopped',1,512,2,CASE WHEN i<=16 THEN now()-interval '31 days' ELSE NULL END,jsonb_build_object('payload',(SELECT string_agg(md5(i::text||':'||j),'') FROM generate_series(1,32) j)) FROM generate_series(1,199945) i`);
  for (let i = 0;i < 16; i++)
    for (const kind of ["live", "soft", "foreign"])
      await pg`INSERT INTO sandboxes(id,org_id,template_id,state,cpu,ram_mb,disk_gb,parent_id,deleted_at) VALUES (${"pfk-child-" + kind + "-" + i},${kind === "foreign" ? "pfk-foreign" : "pfk-target"},'pfk-template','running',1,512,2,${"pfk-" + (i + 1)},${kind === "soft" ? new Date(Date.now() - 20 * 86400000) : null})`;
  for (const id of ["user31", "system91", "system45", "young29", "archived31", "foreign-parent", "foreign-child"])
    await pg`INSERT INTO sandboxes(id,org_id,template_id,state,cpu,ram_mb,disk_gb,backup_s3_key,backup_state,error_message) VALUES (${"pfk-" + id},${id.startsWith("foreign") ? "pfk-foreign" : "pfk-target"},'pfk-template',${id === "archived31" ? "archived" : "stopped"},1,512,2,${id.startsWith("foreign") || id === "young29" ? null : "owned/" + id},${id.startsWith("foreign") || id === "young29" ? null : "completed"},${id.startsWith("system") || id === "archived31" ? "platform failure" : null})`;
  await pg`UPDATE sandboxes SET parent_id='pfk-foreign-parent' WHERE id='pfk-foreign-child'`;
  for (const [id, days] of [["user31", 31], ["system91", 91], ["system45", 45], ["young29", 29], ["archived31", 31]])
    await pg.unsafe(`UPDATE sandboxes SET deleted_at=now()-interval '${days} days' WHERE id='pfk-${id}'`);
  const meta = await Bun.file(root + "/apps/api/drizzle/migrations/meta/0152_snapshot.json").json();
  for (const idx of Object.values(meta.tables["public.sandboxes"].indexes)) {
    const cols = idx.columns.map((c) => `"${c.expression}" ${c.asc ? "ASC" : "DESC"} NULLS ${c.nulls.toUpperCase()}`).join(",");
    await pg.unsafe(`CREATE ${idx.isUnique ? "UNIQUE " : ""}INDEX CONCURRENTLY IF NOT EXISTS "${idx.name}" ON sandboxes USING ${idx.method} (${cols}) ${idx.where ? "WHERE " + idx.where : ""}`);
  }
  await pg.unsafe("VACUUM (ANALYZE) sandboxes");
  const pre = await snapshot(pg);
  assert(pre.counts[0].n === 200000, "wrong count");
  await save("baseline-state", pre);
  await save("eligible-preimages", await pg`SELECT id,org_id,state,error_message,archive_s3_key,archive_s3_bucket,backup_s3_key,backup_s3_bucket,snap_refs_rootfs_key,snap_refs_mem_key,snap_refs_sidecar_key,snap_refs_bucket FROM sandboxes WHERE id=ANY(${eligible}) ORDER BY id`);
  await save("setup", { snapshot: pre, indexes: await pg`SELECT indexname,indexdef FROM pg_indexes WHERE tablename='sandboxes' ORDER BY indexname`, constraints: await pg`SELECT conname,pg_get_constraintdef(oid) definition FROM pg_constraint WHERE conrelid='sandboxes'::regclass`, size: await pg`SELECT pg_relation_size('sandboxes') heap_bytes,pg_total_relation_size('sandboxes') total_bytes` });
  await pg.end();
} else if (mode === "fullbaseline") {
  const pg = mk("pfkd_template");
  await pg.unsafe("VACUUM (ANALYZE) sandboxes");
  await save(process.argv[3], await snapshot(pg));
  await save(process.argv[3] + "-indexes", await pg`SELECT indexname,indexdef FROM pg_indexes WHERE tablename='sandboxes' ORDER BY indexname`);
  await save(process.argv[3] + "-preimages", await pg`SELECT * FROM sandboxes WHERE id=ANY(${eligible}) ORDER BY id`);
  await pg.end();
} else if (mode === "diagnostic") {
  const label = process.argv[3], strategy = process.argv[4], count = 1;
  const pre = await Bun.file(proof + "/baseline-state-audit154.json").json();
  const traces = [], cleanup = [];
  const phaseBegan = performance.now();
  for (let sample = 0;sample < count; sample++) {
    const name = `pfkd_${label.toLowerCase()}_${sample}`;
    const prep = performance.now();
    const telemetry = [await capturePhaseStats(admin, "before_clone")];
    const cloneBegan = performance.now();
    await clone(name, strategy);
    const cloneCompleted = performance.now();
    const pg = mk(name), verify = mk(name, 2);
    telemetry.push(await capturePhaseStats(pg, "after_clone"));
    const warmupPlan = await pg`EXPLAIN (FORMAT JSON) SELECT count(*)::int n,md5(string_agg(md5(s::text),'' ORDER BY id)) digest FROM sandboxes s`;
    const warmupBegan = performance.now();
    const before = await snapshot(pg);
    const warmupCompleted = performance.now();
    assert(canonical(before) === canonical(pre), "clone non-equivalent " + name);
    telemetry.push(await capturePhaseStats(pg, "after_warmup_before_local_clock"));
    // Publish this sample's clock only after clone, warmup and equivalence.
    // Windows are isolated; variable preparation gaps are not continuous load.
    const readinessBarrier = performance.now(), wallClockAtBarrier = Date.now();
    const start = readinessBarrier + 100;
    let windowEnd = null;
    const writes = [];
    let deletion = null, oracle = null;
    const schedule = (offset, fn) => new Promise((resolve, reject) => {
      const scheduled = start + offset;
      const dispatch = () => {
        const remaining = scheduled - performance.now();
        if (remaining > 0) {
          setTimeout(dispatch, Math.max(1, Math.ceil(remaining)));
          return;
        }
        fn().then(resolve, reject);
      };
      setTimeout(dispatch, Math.max(0, Math.ceil(scheduled - performance.now())));
    });
    const tasks = [];
    for (let i = 0;i < 40; i++)
      tasks.push(schedule(i * 50, async () => {
        const scheduled = start + i * 50, began = performance.now(), id = "pfk-" + (1000 + i), value = `${label}:${sample}:${i}`, parent = i % 2 ? "pfk-foreign-parent" : null;
        const trace = { i, id, value, parent, scheduled, began };
        try {
          const result = await pg`UPDATE sandboxes SET error_message=${value},parent_id=${parent} WHERE id=${id} RETURNING id,error_message,parent_id`;
          trace.updateCompleted = performance.now();
          trace.returned = [...result];
          trace.readbackBegan = performance.now();
          trace.readback = [...await verify`SELECT id,error_message,parent_id FROM sandboxes WHERE id=${id}`];
          const expected = [{ id, error_message: value, parent_id: parent }];
          trace.returnOracle = canonical(trace.returned) === canonical(expected);
          trace.readbackOracle = canonical(trace.readback) === canonical(expected);
          trace.ok = trace.returnOracle && trace.readbackOracle;
        } catch (e) {
          trace.ok = false;
          trace.error = String(e);
        }
        trace.completed = performance.now();
        writes.push(trace);
      }));
    tasks.push(schedule(500, async () => {
      deletion = { scheduled: start + 500, began: performance.now() };
      try {
        deletion.returned = [...await pg.unsafe(query.sql, query.params)];
        deletion.completed = performance.now();
        oracle = await check(pg, verify, deletion.returned, pre);
        deletion.ok = true;
      } catch (e) {
        deletion.completed = performance.now();
        deletion.error = String(e);
        deletion.ok = false;
      }
    }));
    tasks.push(schedule(5000, async () => {
      windowEnd = { scheduled: start + 5000, observed: performance.now() };
    }));
    await Promise.all(tasks);
    telemetry.push(await capturePhaseStats(pg, "after_fixed_window"));
    await save(label, { label, strategy, count, protocol: "fixture-clone-diagnostic-only", acceptedPerformanceWin: false, phaseBegan, traces, cleanup, pendingWindow: { sample, name, prep, cloneBegan, cloneCompleted, telemetry, readinessBarrier, start, windowEnd, writes, deletion, oracle } });
    const endState = await verify`SELECT id,parent_id,error_message FROM sandboxes WHERE id=ANY(${writes.map((w) => w.id)}) ORDER BY id`;
    const expectedWrites = writes.map((w) => ({ id: w.id, parent_id: w.parent, error_message: w.value })).sort((a, b) => a.id.localeCompare(b.id));
    const overlapWrites = writes.filter((w) => w.began < deletion.completed && w.updateCompleted > deletion.began).map((w) => w.i);
    const diagnosticGuardFailures = [...writes, deletion].filter((operation) => operation.began - operation.scheduled > 100 || operation.completed - operation.scheduled > 4000).map((operation) => ({ kind: operation.i === undefined ? "DELETE" : "WRITE", i: operation.i ?? null, id: operation.id ?? null, labels: [...(operation.began - operation.scheduled > 100 ? ["DELIVERY_INVALID"] : []), ...(operation.completed - operation.scheduled > 4000 ? ["COMPLETION_INVALID"] : [])], scheduled: operation.scheduled, began: operation.began, completed: operation.completed, dispatchLagMs: operation.began - operation.scheduled, completionMs: operation.completed - operation.scheduled }));
    const trace = { sample, name, prep, strategy, cloneBegan, cloneCompleted, telemetry, diagnosticGuardFailures, prepared: warmupCompleted, readinessBarrier, wallClockAtBarrier, start, windowEnd, drainCompleted: performance.now(), overlapWrites, readOnlyWarmup: { began: warmupBegan, completed: warmupCompleted, rows: before.counts[0].n, digest: before.counts[0].digest, plan: warmupPlan }, cloneSnapshot: before, writes, deletion, oracle, endState };
    traces.push(trace);
    await save(label, { label, strategy, count, protocol: "fixture-clone-diagnostic-only", acceptedPerformanceWin: false, phaseBegan, traces, cleanup });
    assert(canonical(endState) === canonical(expectedWrites), "final exact per-window write state mismatch");
    assert(writes.length === 40 && deletion.ok && writes.every((w) => w.ok), "fixed work or exact oracle failure");
    assert(windowEnd.observed >= start + 5000 && start > readinessBarrier && readinessBarrier >= warmupCompleted, "readiness/window boundary failure");
    assert(overlapWrites.length > 0, "purge lacked overlapping foreground mutation");
    for (const operation of [...writes, deletion]) {
      assert(operation.began >= readinessBarrier && operation.began >= operation.scheduled, "premature offered work");
    }
    await pg.end();
    await verify.end();
    cleanup.push(await destroy(name));
    await save(label, { label, strategy, count, protocol: "fixture-clone-diagnostic-only", acceptedPerformanceWin: false, phaseBegan, traces, cleanup });
  }
  const writeLatencies = traces.flatMap((t) => t.writes.map((w) => w.completed - w.began)).sort((a, b) => a - b);
  const writeP95Ms = writeLatencies[Math.ceil(writeLatencies.length * .95) - 1];
  await save(label, { label, strategy, count, protocol: "fixture-clone-diagnostic-only", phaseBegan, traces, cleanup, writeP95Ms, diagnosticOriginal50msWriteThresholdExceeded: writeP95Ms > 50, diagnosticStatus: traces.some((trace) => trace.diagnosticGuardFailures.length > 0) ? "DIAGNOSTIC_ORIGINAL_DELIVERY_OR_COMPLETION_GUARD_FAILED" : "DIAGNOSTIC_ONLY_NOT_ADMISSION", acceptedPerformanceWin: false, latencyQualification: "UNQUALIFIED_DIAGNOSTIC_NO_EPOCH_OR_CANDIDATE" });
  assert(count === 1 && traces.length === 1 && writeLatencies.length === 40 && cleanup.length === 1, "incomplete diagnostic workload");
} else if (mode === "cleanup") {
  const remaining = await admin`SELECT datname FROM pg_database WHERE datname LIKE 'pfkd_%' ORDER BY datname`;
  await save("final-pre-destruction", remaining);
  for (const r of remaining)
    await destroy(r.datname);
  const absent = await admin`SELECT datname FROM pg_database WHERE datname LIKE 'pfkd_%'`;
  assert(absent.length === 0, "owned database residue");
  await save("database-cleanup", { destroyed: remaining, readback: absent });
} else
  throw Error("unknown mode");
await admin.end();
process.exit(0);
