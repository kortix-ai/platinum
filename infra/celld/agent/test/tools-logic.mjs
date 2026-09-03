// THE TOOLS EVERY OTHER CLAIM RESTS ON.
//
// mutate.mjs decides whether a guard is covered, crash-reporter.mjs decides
// whether a crashing suite is reported as a failure, and js-mask.mjs decides
// which parts of a source the auditors are allowed to touch. Twenty-five suites
// import the second one. Every "0 survived" in this repo is a statement about
// the first.
//
// None of the three had a claim. That is the worst place for an untested tool:
// a bug in mutate.mjs does not fail anything, it makes everything pass — the
// anchor silently misses, the command runs against unmodified code, and "0
// failures" is read as "the guard is covered". Its own header says that has
// already produced three wrong conclusions here.
//
// So this file mutates a scratch file, not a source, and checks what the tool
// actually did to it.
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { commentMask } from "../../tools/js-mask.mjs";
import { watchClaims } from "../../tools/crash-reporter.mjs";

const run = promisify(execFile);
const HERE = new URL("..", import.meta.url).pathname;
const MUTATE = `${HERE}../tools/mutate.mjs`;

let bad = 0, claims = 0;
const check = watchClaims((n, c, d = "") => { claims++; if (c) console.log(`  ok    ${n}`); else { console.log(`  FAIL  ${n}${d ? `\n          ${d}` : ""}`); bad++; } });

const box = mkdtempSync(join(tmpdir(), "tools-logic-"));
process.on("exit", () => rmSync(box, { recursive: true, force: true }));

/** Run mutate.mjs against a scratch file and report what happened to it. */
async function mutate({ content, from, to, cmd, build, line }) {
  const file = join(box, `f${Math.random().toString(36).slice(2)}.js`);
  const seen = join(box, "seen.txt");
  writeFileSync(file, content);
  rmSync(seen, { force: true });
  // The command records what the file looked like WHILE it ran, which is the
  // only way to tell "mutated then restored" from "never mutated".
  const args = ["--file", file, "--from", from, "--to", to,
    ...(line === undefined ? [] : ["--line", String(line)]),
    ...(build === undefined ? [] : ["--build", build]),
    "--", "sh", "-c", cmd ?? `cp ${file} ${seen}`];
  let code = 0, stderr = "";
  try { await run(process.execPath, [MUTATE, ...args]); }
  catch (e) { code = typeof e.code === "number" ? e.code : 1; stderr = String(e.stderr ?? ""); }
  let during = null;
  try { during = readFileSync(seen, "utf8"); } catch { /* the command never ran */ }
  return { code, stderr, during, after: readFileSync(file, "utf8"), ran: during !== null };
}

const SRC = "const a = 1;\nconst b = 2;\nconst a2 = 1;\n";

// ── the anchor is the whole point ───────────────────────────────────────────
// "The patch silently does nothing, the command runs against unmodified code,
// and '0 failures' is read as 'the guard is covered'." — mutate.mjs's own header.
{
  const missed = await mutate({ content: SRC, from: "const zzz = 9;", to: "x" });
  check("AN ANCHOR THAT DOES NOT MATCH DOES NOT RUN THE COMMAND",
    missed.ran === false, `command ran anyway: ${JSON.stringify(missed.during)}`);
  check("and it exits non-zero, so `mutate ... && echo` cannot read as success",
    missed.code !== 0, String(missed.code));
  check("saying which anchor was not found", /not found/.test(missed.stderr), missed.stderr.slice(0, 120));
  check("and the file is untouched", missed.after === SRC);

  const ambiguous = await mutate({ content: SRC, from: "const a", to: "const q" });
  check("an anchor matching TWICE is refused rather than applied to the first",
    ambiguous.ran === false && ambiguous.code !== 0, JSON.stringify({ ran: ambiguous.ran, code: ambiguous.code }));
  check("and says how many times it matched, and to use --line",
    /matches 2 times/.test(ambiguous.stderr) && /--line/.test(ambiguous.stderr), ambiguous.stderr.slice(0, 140));
  const disambiguated = await mutate({ content: SRC, from: "const a", to: "const q", line: 3 });
  check("--line disambiguates, and touches only that line",
    disambiguated.during === "const a = 1;\nconst b = 2;\nconst q2 = 1;\n", JSON.stringify(disambiguated.during));
  const wrongLine = await mutate({ content: SRC, from: "const a", to: "const q", line: 2 });
  check("while --line pointing at a line without the anchor is refused, not applied elsewhere",
    wrongLine.ran === false && wrongLine.code !== 0, JSON.stringify({ ran: wrongLine.ran, code: wrongLine.code }));
}

// ── mutated during, restored after ──────────────────────────────────────────
{
  const ok = await mutate({ content: SRC, from: "const b = 2;", to: "const b = 99;" });
  check("a matching anchor IS applied while the command runs",
    ok.during === "const a = 1;\nconst b = 99;\nconst a2 = 1;\n", JSON.stringify(ok.during));
  check("and the file is restored BYTE-IDENTICALLY afterwards",
    ok.after === SRC, JSON.stringify(ok.after));
  check("a command that succeeds exits 0", ok.code === 0, String(ok.code));

  const failing = await mutate({ content: SRC, from: "const b = 2;", to: "const b = 99;", cmd: "exit 3" });
  check("the exit code is the COMMAND's, which is what makes a mutant readable as caught",
    failing.code === 3, String(failing.code));
  check("and the file is restored even when the command failed", failing.after === SRC);

  const killed = await mutate({ content: SRC, from: "const b = 2;", to: "const b = 99;", cmd: "kill -TERM $$" });
  check("and even when the command is killed by a signal", killed.after === SRC, JSON.stringify(killed.after));
}

// ── --build, and the stale-bundle false negative ────────────────────────────
// "A MUTATED SOURCE THAT IS BUNDLED MUST BE REBUILT FIRST" — this cost a real
// finding: removing the agent's alarm re-arm strands four of five queued turns,
// and every mutation of it read as "0 claims failed" because dist/worker.js was
// never rebuilt.
{
  const built = await mutate({
    content: SRC, from: "const b = 2;", to: "const b = 99;",
    build: `cp ${join(box, "built-src")} ${join(box, "built-out")} 2>/dev/null || true`,
  });
  check("a build that succeeds still runs the command", built.ran === true);
  const broken = await mutate({
    content: SRC, from: "const b = 2;", to: "const b = 99;", build: "exit 1",
  });
  check("A BUILD THAT FAILS ABORTS, rather than testing stale output",
    broken.ran === false, `command ran against a failed build: ${JSON.stringify(broken.during)}`);
  check("and says so, rather than reporting the command's silence as a pass",
    broken.code !== 0 && /--build failed/.test(broken.stderr), broken.stderr.slice(0, 140));
  check("with the file restored anyway", broken.after === SRC);
}

// ── crash-reporter: a crash must read as a failure ──────────────────────────
// Four separate times a claim detected its mutation by THROWING rather than
// failing: node printed a stack trace and the run ended with no FAIL line, which
// the suite runner — which greps for FAIL — reads as a broken file rather than
// the regression it is.
{
  const script = join(box, "crasher.mjs");
  const runSuite = async (body) => {
    writeFileSync(script, `import { watchClaims } from "${HERE}../tools/crash-reporter.mjs";\n` +
      'const check = watchClaims((n, c) => console.log(c ? `  ok    ${n}` : `  FAIL  ${n}`));\n' + body);
    try { const r = await run(process.execPath, [script]); return { code: 0, out: r.stdout }; }
    catch (e) { return { code: e.code ?? 1, out: String(e.stdout ?? "") }; }
  };
  const crashed = await runSuite('check("the first claim", true);\nthrow new Error("boom");\n');
  check("an uncaught throw becomes a FAIL LINE, not a bare stack trace",
    /^\s*FAIL\s+the suite threw/m.test(crashed.out), crashed.out.slice(0, 160));
  check("naming the last claim that got through, so the reader knows where it stopped",
    /after "the first claim"/.test(crashed.out), crashed.out.slice(0, 200));
  check("and the process exits non-zero, so a runner notices", crashed.code !== 0, String(crashed.code));

  const rejected = await runSuite('check("one", true);\nawait Promise.reject(new Error("nope"));\n');
  check("an unhandled rejection is reported the same way",
    /FAIL\s+the suite (threw|rejected)/.test(rejected.out), rejected.out.slice(0, 160));

  // A throw while the claim is IN FLIGHT — inside the check itself, not while
  // its argument is being evaluated — is the case that needs the reporter to
  // remember which claim it was on. An alternation that accepts either wording
  // would pass without that memory, which is how a claim stops being one.
  writeFileSync(script, `import { watchClaims } from "${HERE}../tools/crash-reporter.mjs";\n` +
    'const check = watchClaims((n) => { if (n === "the one in flight") throw new Error("inside the check"); console.log(`  ok    ${n}`); });\n' +
    'check("an earlier claim", true);\ncheck("the one in flight", true);\n');
  let inFlight;
  try { inFlight = { out: (await run(process.execPath, [script])).stdout }; }
  catch (e) { inFlight = { out: String(e.stdout ?? "") }; }
  check("a throw while a claim is IN FLIGHT names THAT claim, not the one before it",
    /while checking "the one in flight"/.test(inFlight.out), inFlight.out.slice(0, 220));

  const clean = await runSuite('check("passes", true);\ncheck("fails", false);\n');
  check("and a suite that does not crash is passed through untouched",
    /ok    passes/.test(clean.out) && /FAIL  fails/.test(clean.out) && !/the suite threw/.test(clean.out),
    clean.out.slice(0, 160));
}

// ── js-mask: mask comments, and nothing else ────────────────────────────────
// Under-masking gives a false finding (prose reported as an untested guard).
// OVER-masking is worse: the auditor silently skips real code and still prints
// "0 survived".
{
  const masked = (src, needle) => {
    const m = commentMask(src);
    const i = src.indexOf(needle);
    return i === -1 ? null : Boolean(m[i]);
  };
  check("a line comment is masked", masked("// if (x) y;\n", "if (x)") === true);
  check("a block comment is masked", masked("/* if (x) y; */\n", "if (x)") === true);
  check("an unterminated block comment masks to the end of the file",
    masked("code;\n/* if (x)\nmore\n", "if (x)") === true);
  check("REAL CODE IS NOT MASKED", masked("if (x) y;\n", "if (x)") === false);
  check("code after a line comment ends is not masked",
    masked("// note\nif (x) y;\n", "if (x)") === false);
  check("code after a block comment closes is not masked",
    masked("/* note */ if (x) y;\n", "if (x)") === false);
  check("a division is not mistaken for a comment", masked("const r = a / b; if (x) y;\n", "if (x)") === false);

  // The regression that matters: over-masking on the real sources would make
  // both auditors quietly audit less while still reporting success. Exactly one
  // conditional in this repo lives inside a comment — r2.js's header explains
  // the null contract with `if (!o)` in it — and that number is the guard.
  const sources = [];
  for (const dir of [`${HERE}src`, `${HERE}../bindings`]) {
    for (const f of readdirSync(dir)) if (f.endsWith(".js")) sources.push(join(dir, f));
  }
  let inComment = 0, total = 0;
  const where = [];
  for (const f of sources) {
    const src = readFileSync(f, "utf8");
    const m = commentMask(src);
    for (const hit of src.matchAll(/(^|[\s;{}])if\s*\(/g)) {
      total++;
      if (m[hit.index]) { inComment++; where.push(`${f.split("/").pop()}:${src.slice(0, hit.index).split("\n").length}`); }
    }
  }
  check(`exactly one conditional across all ${sources.length} sources is inside a comment, and it is r2.js's`,
    inComment === 1 && where[0]?.startsWith("r2.js:"), `${inComment} masked: ${where.join(", ")}`);
  check("and the other several hundred are code the auditors will still mutate",
    total - inComment > 200, `${total - inComment} auditable conditionals`);
}

console.log(bad ? `\n  ${bad} failure(s) of ${claims}` : `\n  the tools the other claims rest on: ${claims} claims`);
process.exit(bad ? 1 : 0);
