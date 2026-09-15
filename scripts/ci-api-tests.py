#!/usr/bin/env python3
"""Run discovered API suites in separate Bun processes, with bounded concurrency.

Integration/coverage shards each own a CI service database. Keep them serial
within that database; only database-free unit files may overlap. Discovery, not
an allow-list or a timing cache, determines which files must run.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time
import xml.etree.ElementTree as ET


def discover(root, lane):
    files = []
    for directory in ("src", "scripts"):
        base = root / directory
        if not base.is_dir():
            raise ValueError(f"missing discovery directory: {base}")
        for path in base.rglob("*.test.ts"):
            integration = path.name.endswith(".int.test.ts")
            if lane == "unit" and integration or lane == "integration" and not integration:
                continue
            files.append(path.relative_to(root).as_posix())
    files.sort()
    if not files:
        raise ValueError(f"no {lane} test files discovered")
    return files


def partition(files, shard, total):
    if not 1 <= shard <= total:
        raise ValueError("shard must be between 1 and shards")
    return files[shard - 1::total]


def run_file(root, file, output, coverage, bun, timeout=180):
    log = output / (file + ".log")
    log.parent.mkdir(parents=True, exist_ok=True)
    report = output / (file + ".junit.xml")
    command = [bun, "test", "--reporter=junit", "--reporter-outfile=" + str(report)]
    if coverage:
        command += ["--coverage", "--coverage-reporter=lcov",
                    "--coverage-dir=" + str(output / (file + ".coverage"))]
    # ./ makes this an explicit file, not Bun's substring path filter.
    command.append("./" + file)
    start = time.monotonic()
    with log.open("w") as stream:
        try:
            process = subprocess.Popen(command, cwd=root, stdout=stream,
                                       stderr=subprocess.STDOUT, start_new_session=True)
            status = process.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait()
            status = 124
            stream.write(f"\nCI file process exceeded {timeout} seconds\n")
    text = log.read_text()
    try:
        document = ET.parse(report).getroot()
        tests = int(document.attrib.get("tests", "0"))
        failures = int(document.attrib.get("failures", "0")) + int(document.attrib.get("errors", "0"))
        if document.tag != "testsuites":
            tests = 0
    except (OSError, ET.ParseError, ValueError):
        tests, failures = 0, 0
    # A nested subprocess can print a valid-looking Bun summary even when its
    # parent exits early. Require the outer runner's structured report instead.
    if status == 0 and (tests == 0 or failures):
        status = 1
        text += "\n::error::file exited without a successful nonempty Bun test report\n"
    return {"file": file, "seconds": round(time.monotonic() - start, 3),
            "exit": status, "tests": tests}, text


def verify_reports(root, lane, output, total):
    expected = discover(root, lane)
    manifests = list(output.glob("*/manifest.json"))
    if len(manifests) != total:
        raise ValueError(f"expected {total} shard manifests, found {len(manifests)}")
    seen = set()
    for path in manifests:
        manifest = json.loads(path.read_text())
        shard = manifest["shard"]
        if shard in seen or manifest["shards"] != total or manifest["lane"] != lane:
            raise ValueError("duplicate or inconsistent shard manifest")
        seen.add(shard)
        selected = partition(expected, shard, total)
        if manifest["discovered"] != expected or manifest["selected"] != selected:
            raise ValueError("shard manifest differs from current test discovery")
        results = json.loads((path.parent / "results.json").read_text())["results"]
        if sorted(result["file"] for result in results) != selected:
            raise ValueError("shard did not report every selected file exactly once")
        if any(result.get("exit") != 0 or result.get("tests", 0) < 1 for result in results):
            raise ValueError("shard contains a failed or empty test report")
    return expected


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("lane", choices=("unit", "integration", "coverage"))
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1] / "apps/api")
    parser.add_argument("--shard", type=int, default=1)
    parser.add_argument("--shards", type=int, default=1)
    parser.add_argument("--workers", type=int, default=1)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--list", action="store_true")
    parser.add_argument("--verify-shards", action="store_true")
    args = parser.parse_args()
    if args.shards < 1:
        parser.error("shards must be positive")
    if args.verify_shards:
        verify_reports(args.root, args.lane, args.output, args.shards)
        print("Every shard completed its exact discovered test inventory")
        return 0
    if args.workers < 1 or args.workers > 4:
        parser.error("workers must be between 1 and 4")
    if args.lane != "unit" and args.workers != 1:
        parser.error("integration and coverage files must be serial within each database")
    try:
        files = discover(args.root, args.lane)
        selected = partition(files, args.shard, args.shards)
        if not selected:
            raise ValueError("empty shard; reduce the shard count")
    except ValueError as error:
        parser.error(str(error))
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=True)
    if any(output.iterdir()):
        parser.error("output must be empty; stale reports must not survive a rerun")
    manifest = {"lane": args.lane, "shard": args.shard, "shards": args.shards,
                "discovered": files, "selected": selected}
    (output / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    if args.list:
        print(json.dumps(manifest))
        return 0
    print(f"{args.lane}: {len(selected)}/{len(files)} files; shard {args.shard}/{args.shards}; workers={args.workers}", flush=True)
    results = []
    started = time.monotonic()
    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        pending = [pool.submit(run_file, args.root, file, output, args.lane == "coverage", "bun")
                   for file in selected]
        for future in as_completed(pending):
            result, text = future.result()
            results.append(result)
            print(f"\n--- {result['file']} ({result['seconds']}s) ---\n{text}", flush=True)
    results.sort(key=lambda result: result["file"])
    summary = {"seconds": round(time.monotonic() - started, 3), "results": results}
    (output / "results.json").write_text(json.dumps(summary, indent=2) + "\n")
    failed = [result for result in results if result["exit"] != 0]
    print(f"Completed {len(results)}/{len(selected)} files in {summary['seconds']}s; {len(failed)} failed")
    for result in sorted(results, key=lambda result: -result["seconds"])[:10]:
        print(f"  {result['seconds']:8.3f}s {result['file']}")
    return int(bool(failed) or len(results) != len(selected))


if __name__ == "__main__":
    sys.exit(main())
