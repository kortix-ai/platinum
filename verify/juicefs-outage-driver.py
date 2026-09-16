#!/usr/bin/env python3
"""Root-only, Development-only JuiceFS dependency outage test driver.

This is deliberately an explicit verification tool; it is not installed by a
host rollout.  It owns only its per-token nft table and durable state below
/var/lib/platinum/juicefs-outage.  The rollback timer invokes this file again,
so a killed arm process cannot leave a test firewall behind.
"""
from __future__ import annotations

import argparse
import hashlib
import errno
import fcntl
import ipaddress
import json
import os
import re
import secrets
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from urllib.parse import urlparse

STATE = Path("/var/lib/platinum/juicefs-outage")
INSTALL_DIR = Path("/opt/platinum/verify")
ACTIVE_DRIVER = INSTALL_DIR / "juicefs-outage-driver.active.json"
CARRIER = Path("/etc/platinum/juicefs.env")
HOST_ID = Path("/var/lib/platinum/host-id")
MOUNT_UNIT = "platinum-juicefs-mount.service"
ROLLBACK_PREFIX = "platinum-juicefs-outage-rollback-"
ALLOWLIST = {
    "host_01M1FV18QG8X21KP4VD406GKXT",
    "host_01M1FV3T27AK58Z8VPSBP232Y8",
}
TOKEN_RE = re.compile(r"^[a-f0-9]{24}$")
MAX_DURATION = 300
COMMAND_TIMEOUT = 8
LOCK_TIMEOUT = 5


class Refuse(RuntimeError):
    pass


def die(message: str) -> None:
    raise Refuse(message)


def root_regular(path: Path, mode: int | None = None) -> os.stat_result:
    st = path.stat(follow_symlinks=False)
    if not stat.S_ISREG(st.st_mode) or st.st_uid != 0 or (st.st_mode & 0o022):
        die(f"unsafe root-owned file: {path}")
    if mode is not None and (st.st_mode & 0o777) != mode:
        die(f"unexpected mode for {path}")
    return st


def run(*args: str, input: str | None = None, timeout: int = COMMAND_TIMEOUT) -> str:
    try:
        p = subprocess.run(args, input=input, text=True, capture_output=True,
                           timeout=timeout, check=False)
    except subprocess.TimeoutExpired as exc:
        die(f"timed out: {args[0]}")
    if p.returncode:
        die(f"command failed ({args[0]}): {(p.stderr or p.stdout).strip()[:300]}")
    return p.stdout


def carrier() -> dict[str, str]:
    root_regular(CARRIER, 0o600)
    values: dict[str, str] = {}
    for line in CARRIER.read_text(encoding="utf-8").splitlines():
        if not line or "=" not in line:
            continue
        key, value = line.split("=", 1)
        if key in values:
            die(f"duplicate carrier key: {key}")
        values[key] = value
    for key in ("PT_JUICEFS_VOLUMES_ENABLED", "PT_JUICEFS_ENVIRONMENT",
                "PT_JUICEFS_META_URL", "PT_JUICEFS_S3_ENDPOINT"):
        if not values.get(key):
            die(f"carrier lacks {key}")
    if values["PT_JUICEFS_VOLUMES_ENABLED"] != "1" or values["PT_JUICEFS_ENVIRONMENT"] != "development":
        die("carrier is not enabled Development JuiceFS")
    return values


def trusted_dependencies(values: dict[str, str]) -> dict[str, tuple[list[str], int]]:
    """Parse both carrier-owned dependencies before selecting either outage.

    The selected dependency is the only one blocked, but a malformed second
    carrier value must never turn this into a caller-directed endpoint tool.
    """
    return {
        "metadata": endpoint(values["PT_JUICEFS_META_URL"], "metadata"),
        "object": endpoint(values["PT_JUICEFS_S3_ENDPOINT"], "object"),
    }


def canonical_host() -> str:
    root_regular(HOST_ID, 0o644)
    host = HOST_ID.read_text(encoding="utf-8").strip()
    if host not in ALLOWLIST:
        die("host is not a trusted Development outage-test carrier")
    return host


def endpoint(value: str, label: str) -> tuple[list[str], int]:
    u = urlparse(value)
    if u.scheme not in ("postgres", "http", "https") or not u.hostname:
        die(f"invalid {label} endpoint in carrier")
    if u.password or u.fragment or (label == "metadata" and (u.username is None or not u.path.startswith("/juicefs_dev"))):
        die(f"unsafe {label} endpoint in carrier")
    port = u.port or (5432 if u.scheme == "postgres" else (443 if u.scheme == "https" else 80))
    try:
        infos = socket.getaddrinfo(u.hostname, port, type=socket.SOCK_STREAM)
    except socket.gaierror as exc:
        die(f"cannot resolve {label} carrier endpoint: {exc}")
    ips = sorted({ipaddress.ip_address(i[4][0]).compressed for i in infos})
    if not ips:
        die(f"no {label} addresses")
    return ips, port


def allowed_dependency_peers(dependencies: dict[str, tuple[list[str], int]]) -> set[tuple[str, int]]:
    return {(ip, port) for ips, port in dependencies.values() for ip in ips}


def refuse_uncovered_established_clients(unit: dict[str, str], dependencies: dict[str, tuple[list[str], int]]) -> None:
    ss = verified_system_binary("ss")
    pids = {entry.split(":", 1)[0] for entry in unit["Clients"].split(",")}
    output = run(ss, "-Htnp", "state", "established")
    for line in output.splitlines():
        if not any(("pid=" + pid + ",") in line or ("pid=" + pid + ")") in line for pid in pids):
            continue
        fields = line.split()
        # `ss -H` suppresses the State header/column even when the command
        # filters by `state established`: receive-q, send-q, local, peer,
        # process.  Do not accidentally parse the process/users field as peer.
        if len(fields) < 4:
            die("cannot parse established JuiceFS client connection")
        peer = fields[3]
        match = re.fullmatch(r"\[?([^\]]+)\]?:(\d+)", peer)
        if not match:
            die("cannot prove established JuiceFS peer endpoint")
        try:
            peer_ip = ipaddress.ip_address(match.group(1)).compressed
        except ValueError:
            die("established JuiceFS peer is not a literal IP")
        if (peer_ip, int(match.group(2))) not in allowed_dependency_peers(dependencies):
            die("established JuiceFS peer is outside the derived outage target set")


def proc_starttime(pid: str) -> str:
    # Field 22 survives PID reuse detection.  comm may contain spaces, so find
    # the closing ')' before splitting the remaining fields.
    text = (Path("/proc") / pid / "stat").read_text(encoding="utf-8")
    rest = text[text.rfind(")") + 2:].split()
    if len(rest) < 20:
        die("malformed /proc stat")
    return rest[19]


def unit_properties() -> dict[str, str]:
    systemctl = verified_system_binary("systemctl")
    out = run(systemctl, "show", MOUNT_UNIT, "--no-page", "--property=ActiveState,Delegate,MainPID,InvocationID,ControlGroup,ActiveEnterTimestampMonotonic")
    props = dict(line.split("=", 1) for line in out.splitlines() if "=" in line)
    if props.get("ActiveState") != "active" or props.get("Delegate") != "no":
        die("JuiceFS mount service identity is not active/delegation-safe")
    if not props.get("MainPID", "0").isdigit() or int(props["MainPID"]) <= 1 or not props.get("InvocationID"):
        die("JuiceFS mount service lacks PID/invocation identity")
    cg = props.get("ControlGroup", "")
    if not cg.startswith("/") or ".." in cg:
        die("unsafe JuiceFS cgroup")
    cpath = Path("/sys/fs/cgroup") / cg.lstrip("/")
    try:
        st = cpath.stat()
    except OSError as exc:
        die(f"JuiceFS cgroup unavailable: {exc}")
    if not stat.S_ISDIR(st.st_mode) or not (Path("/sys/fs/cgroup/cgroup.controllers").exists()):
        die("cgroup v2 unavailable")
    pid_cgroup = Path("/proc") / props["MainPID"] / "cgroup"
    if not pid_cgroup.read_text(encoding="utf-8").startswith("0::" + cg + "\n"):
        die("JuiceFS MainPID is not in declared cgroup")
    juicefs = Path("/usr/local/bin/juicefs")
    jst = root_regular(juicefs, 0o755)
    clients = []
    for pid in cpath.joinpath("cgroup.procs").read_text(encoding="utf-8").splitlines():
        try:
            cmdline = (Path("/proc") / pid / "cmdline").read_bytes().replace(b"\0", b" ")
        except OSError:
            continue
        argv0 = cmdline.split(b" ", 1)[0].decode("utf-8", "surrogateescape")
        if argv0 == str(juicefs):
            pst = (Path("/proc") / pid / "exe").stat()
            if (pst.st_dev, pst.st_ino) != (jst.st_dev, jst.st_ino):
                die("JuiceFS client executable identity differs from canonical install")
            clients.append(pid + ":" + proc_starttime(pid))
    if not clients:
        die("no JuiceFS client belongs to the declared cgroup")
    props["CgroupInode"] = str(st.st_ino)
    props["MainPIDStartTime"] = proc_starttime(props["MainPID"])
    props["Clients"] = ",".join(sorted(clients))
    return props


def table(token: str) -> str:
    return "platinum_jfs_outage_" + token


def nft_document(token: str, cgroup: str, targets: list[str], port: int) -> tuple[str, list[dict[str, object]]]:
    name = table(token)
    # `create table` is an exclusive nft operation.  Unlike `add table`, it
    # cannot silently proceed through a same-name creation race.
    rules = [f"create table inet {name}",
             f"add chain inet {name} input {{ type filter hook input priority -300; policy accept; }}",
             f"add chain inet {name} output {{ type filter hook output priority -300; policy accept; }}"]
    # `socket cgroupv2` associates an outgoing socket with the exact systemd
    # cgroup; INPUT uses the reply socket.  No global endpoint-only rule exists.
    depth = len([part for part in cgroup.split("/") if part])
    if depth < 1:
        die("unsafe empty JuiceFS cgroup")
    ownership: list[dict[str, object]] = []
    for n, ip in enumerate(targets):
        family = "ip6" if ":" in ip else "ip"
        out, inn = f"pt-jfs-{token}-out-{n}", f"pt-jfs-{token}-in-{n}"
        ownership.extend((
            {"comment": out, "chain": "output", "family": family, "address": ip,
             "port": port, "direction": "daddr"},
            {"comment": inn, "chain": "input", "family": family, "address": ip,
             "port": port, "direction": "saddr"},
        ))
        # nft requires a rule comment to be the final statement. Keep the
        # counter/drop expression order reflected by the JSON ownership proof.
        rules.append(f'add rule inet {name} output socket cgroupv2 level {depth} "{cgroup.lstrip("/")}" {family} daddr {ip} tcp dport {port} counter drop comment "{out}"')
        rules.append(f'add rule inet {name} input socket cgroupv2 level {depth} "{cgroup.lstrip("/")}" {family} saddr {ip} tcp sport {port} counter drop comment "{inn}"')
    return "\n".join(rules) + "\n", ownership


def state_path(token: str) -> Path:
    if not TOKEN_RE.fullmatch(token):
        die("invalid outage token")
    return STATE / (token + ".json")


def atomic_json(path: Path, obj: dict) -> None:
    STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(STATE, 0o700)
    fd, tmp = tempfile.mkstemp(prefix=".state-", dir=STATE)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(obj, f, sort_keys=True)
            f.write("\n")
            f.flush(); os.fsync(f.fileno())
        os.replace(tmp, path)
        directory = os.open(STATE, os.O_RDONLY | os.O_DIRECTORY)
        try: os.fsync(directory)
        finally: os.close(directory)
    finally:
        try: os.unlink(tmp)
        except FileNotFoundError: pass


class Locked:
    def __init__(self, token: str): self.path = STATE / (token + ".lock"); self.fd: int | None = None
    def __enter__(self):
        STATE.mkdir(mode=0o700, parents=True, exist_ok=True); os.chmod(STATE, 0o700)
        self.fd = os.open(self.path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        until = time.monotonic() + LOCK_TIMEOUT
        while True:
            try: fcntl.flock(self.fd, fcntl.LOCK_EX | fcntl.LOCK_NB); return self
            except BlockingIOError:
                if time.monotonic() >= until: die("outage token lock timed out")
                time.sleep(.05)
    def __exit__(self, *unused):
        if self.fd is not None: os.close(self.fd)


def load(token: str) -> dict:
    path = state_path(token); root_regular(path, 0o600)
    try: data = json.loads(path.read_text(encoding="utf-8"))
    except Exception as exc: die(f"invalid outage state: {exc}")
    if data.get("token") != token or data.get("table") != table(token): die("state identity mismatch")
    return data


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def verify_installed_driver(state: dict | None = None) -> dict[str, str]:
    """Return the immutable installed rollback executable identity.

    An active outage never follows a mutable convenience path.  The installer
    writes a root-only manifest naming a content-addressed executable; the
    state persists that exact identity for timer and rollback verification.
    """
    root_regular(ACTIVE_DRIVER, 0o600)
    try:
        active = json.loads(ACTIVE_DRIVER.read_text(encoding="utf-8"))
    except Exception as exc:
        die(f"invalid active rollback manifest: {exc}")
    digest, path_s = active.get("sha256"), active.get("path")
    if not isinstance(digest, str) or not re.fullmatch(r"[a-f0-9]{64}", digest) or not isinstance(path_s, str):
        die("invalid active rollback manifest identity")
    path = Path(path_s)
    if path.parent != INSTALL_DIR or path.name != f"juicefs-outage-driver-{digest}.py":
        die("rollback executable is not a canonical immutable install")
    root_regular(path, 0o700)
    if not os.access(path, os.X_OK) or sha256_file(path) != digest:
        die("rollback executable content identity changed")
    identity = {"path": str(path), "sha256": digest}
    if state is not None and state.get("rollback_executable") != identity:
        die("rollback executable differs from persisted state")
    return identity


def verified_system_binary(name: str) -> str:
    path = shutil.which(name, path="/usr/sbin:/usr/bin:/sbin:/bin")
    if not path:
        die(f"missing required executable: {name}")
    root_regular(Path(path))
    return path


def systemctl_properties(raw: str, required: set[str]) -> dict[str, str]:
    result: dict[str, str] = {}
    for line in raw.splitlines():
        if "=" not in line:
            die("malformed systemctl property readback")
        key, value = line.split("=", 1)
        if key in result:
            die("duplicate systemctl property readback")
        result[key] = value
    # The caller requests this exact property set.  Extra or malformed lines
    # mean we no longer have a typed, independently parsed readback.
    if set(result) != required:
        die("incomplete systemctl property readback")
    return result


def parse_timer_readback(raw: str, bus_value: str, now_usec: int, deadline_usec: int) -> None:
    props = systemctl_properties(raw, {"ActiveState"})
    match = re.fullmatch(r"t ([1-9][0-9]*)\n?", bus_value)
    if not match:
        die("invalid typed rollback timer deadline")
    next_usec = int(match.group(1))
    if props["ActiveState"] != "active" or next_usec <= now_usec or next_usec > deadline_usec + 2_000_000:
        die("rollback timer is not active with a bounded future deadline")


def timer_object_path(raw: str, unit: str) -> str:
    """Decode Manager.GetUnit's typed object result for this exact timer."""
    escaped = "".join(char if char in "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789" else f"_{ord(char):02x}" for char in unit)
    expected = "/org/freedesktop/systemd1/unit/" + escaped
    match = re.fullmatch(r'o "(' + re.escape(expected) + r')"\n?', raw)
    if not match:
        die("Manager.GetUnit did not return the exact rollback timer object path")
    return match.group(1)


def parse_service_readback(raw: str, executable: str, token: str) -> None:
    props = systemctl_properties(raw, {"ActiveState", "SubState", "ExecStart", "Restart", "RestartUSec"})
    # A newly armed on-active timer has not invoked its rollback service yet.
    # An active service at this point is an early/ambiguous execution, not a
    # successfully installed backstop.
    if props["ActiveState"] != "inactive" or props["SubState"] != "dead" or props["Restart"] != "on-failure" or props["RestartUSec"] not in ("1s", "1000000"):
        die("rollback service retry policy readback failed")
    # systemctl's structured ExecStart display is one or more braced command
    # records.  Accept exactly one record and exact argv, not a substring.
    records = re.findall(r"\{\s*path=([^ ;]+)\s*;\s*argv\[\]=(.*?)\s*;[^{}]*\}", props["ExecStart"])
    if len(records) != 1:
        die("rollback service command readback is ambiguous")
    path, argv = records[0]
    if path != executable or argv.split() != [executable, "rollback", token]:
        die("rollback service command differs from exact immutable argv")


def schedule(state: dict, seconds: int) -> bool:
    rollback_identity = verify_installed_driver(state)
    exe = rollback_identity["path"]
    systemd_run = verified_system_binary("systemd-run"); systemctl = verified_system_binary("systemctl"); busctl = verified_system_binary("busctl"); unit = ROLLBACK_PREFIX + state["token"]
    run(systemd_run, "--unit=" + unit, "--on-active=" + str(seconds) + "s",
        "--timer-property=AccuracySec=1s", "--property=Restart=on-failure", "--property=RestartSec=1s",
        exe, "rollback", state["token"])
    timer_unit = unit + ".timer"
    timer = run(systemctl, "show", timer_unit, "--no-page", "--property=ActiveState")
    timer_path = timer_object_path(run(busctl, "call", "org.freedesktop.systemd1", "/org/freedesktop/systemd1", "org.freedesktop.systemd1.Manager", "GetUnit", "s", timer_unit), timer_unit)
    timer_deadline = run(busctl, "get-property", "org.freedesktop.systemd1", timer_path, "org.freedesktop.systemd1.Timer", "NextElapseUSecMonotonic")
    service = run(systemctl, "show", unit + ".service", "--no-page", "--property=ActiveState,SubState,ExecStart,Restart,RestartUSec")
    parse_timer_readback(timer, timer_deadline, time.monotonic_ns() // 1000, int(state["deadline_monotonic"] * 1_000_000))
    parse_service_readback(service, exe, state["token"])
    # Scheduling cannot resurrect an operator/timer cancellation written while
    # systemd calls were in flight.  A later arm sees this terminal marker.
    with Locked(state["token"]):
        current = load(state["token"])
        if current.get("terminal_cancelled") or current.get("status") != "prepared" or time.monotonic() >= current["deadline_monotonic"]:
            return False
        current["timer"] = unit + ".timer"; current["service"] = unit + ".service"
        atomic_json(state_path(state["token"]), current)
    return True


def nft_apply(document: str) -> None:
    nft = verified_system_binary("nft")
    run(nft, "--check", "-f", "-", input=document)
    run(nft, "-f", "-", input=document)


def nft_table_absent(nft: str, name: str) -> bool:
    # Only a successful complete table inventory can establish absence.  A
    # failed netlink request, permission error, or timeout is never absence.
    inventory = run(nft, "list", "tables")
    return f"table inet {name}" not in inventory.splitlines()


def typed_rule_expr(expected: dict[str, object], cgroup: str) -> list[dict[str, object]]:
    return [
        {"match": {"op": "==", "left": {"socket": {"key": "cgroupv2"}}, "right": cgroup.lstrip("/")}},
        {"match": {"op": "==", "left": {"payload": {"protocol": expected["family"], "field": expected["direction"]}}, "right": expected["address"]}},
        {"match": {"op": "==", "left": {"payload": {"protocol": "tcp", "field": "dport" if expected["chain"] == "output" else "sport"}}, "right": expected["port"]}},
        {"counter": None}, {"drop": None},
    ]


def exact_owned_rule_expr(expr: object, expected: dict[str, object], cgroup: str, retired_inode: str | None = None) -> bool:
    """Accept only the typed rule shape we created; counters are dynamic."""
    if not isinstance(expr, list) or len(expr) != 5:
        return False
    want = typed_rule_expr(expected, cgroup)
    if expr[1:3] != want[1:3] or expr[4] != {"drop": None}:
        return False
    match = expr[0].get("match") if isinstance(expr[0], dict) and set(expr[0]) == {"match"} else None
    right = match.get("right") if isinstance(match, dict) and set(match) == {"op", "left", "right"} and match.get("op") == "==" else None
    allowed_right = {cgroup.lstrip("/")}
    if retired_inode is not None:
        if not re.fullmatch(r"[1-9][0-9]*", retired_inode): return False
        allowed_right.add(retired_inode)
    left = match.get("left") if isinstance(right, str) and right in allowed_right else None
    socket = left.get("socket") if isinstance(left, dict) and set(left) == {"socket"} else None
    depth = len([part for part in cgroup.split("/") if part])
    if socket not in ({"key": "cgroupv2"}, {"key": "cgroupv2", "level": depth}):
        return False
    counter = expr[3]
    return isinstance(counter, dict) and set(counter) == {"counter"} and isinstance(counter["counter"], dict) \
        and set(counter["counter"]) == {"packets", "bytes"} \
        and all(type(value) is int and value >= 0 for value in counter["counter"].values())


def verify_owned_listing(state: dict, raw: str, retired_inode: str | None = None) -> dict:
    try:
        doc = json.loads(raw)
    except json.JSONDecodeError as exc:
        die(f"cannot parse nft ownership readback: {exc}")
    expected_rules = {entry["comment"]: entry for entry in state.get("ownership", [])}
    if len(expected_rules) != len(state.get("ownership", [])):
        die("persisted nft ownership is ambiguous")
    chains: dict[str, dict] = {}
    rules: dict[str, dict] = {}
    tables = 0
    if not isinstance(doc.get("nftables"), list):
        die("nft ownership readback lacks a table list")
    for item in doc["nftables"]:
        if not isinstance(item, dict):
            die("malformed nft ownership item")
        # nft's JSON header is not table state. Everything else returned by
        # `list table` must be one of our exact table/chain/rule records.
        if set(item) == {"metainfo"}:
            continue
        if set(item) - {"table", "chain", "rule"}:
            die("owned nft table contains a set, map, or unknown object")
        tab = item.get("table")
        chain = item.get("chain")
        rule = item.get("rule")
        if tab:
            if tab.get("family") != "inet" or tab.get("name") != state["table"]:
                die("nft ownership readback contains an unexpected table")
            if set(tab) - {"family", "name", "handle"} or not isinstance(tab.get("handle", 0), int):
                die("owned nft table metadata changed")
            tables += 1
        if chain:
            if chain.get("family") != "inet" or chain.get("table") != state["table"]:
                die("nft ownership readback contains an unexpected chain")
            name = chain.get("name")
            if name in chains: die("duplicate owned nft chain")
            chains[name] = chain
        if rule:
            if rule.get("family") != "inet" or rule.get("table") != state["table"]:
                die("nft ownership readback contains an unexpected rule")
            comment = rule.get("comment")
            if comment in rules: die("duplicate owned nft rule")
            rules[comment] = rule
    expected_chains = {
        "input": ("input", "filter", -300, "accept"),
        "output": ("output", "filter", -300, "accept"),
    }
    if tables != 1 or set(chains) != set(expected_chains) or set(rules) != set(expected_rules):
        die("nft table does not exactly match persisted ownership")
    for name, (hook, chain_type, priority, policy) in expected_chains.items():
        chain = chains[name]
        if set(chain) - {"family", "table", "name", "hook", "type", "prio", "policy", "handle"} \
            or not isinstance(chain.get("handle", 0), int) \
            or (chain.get("hook"), chain.get("type"), chain.get("prio"), chain.get("policy")) != (hook, chain_type, priority, policy):
            die("owned nft base chain structure changed")
    for comment, expected in expected_rules.items():
        rule = rules[comment]
        if rule.get("chain") != expected["chain"]:
            die("owned nft rule chain changed")
        if set(rule) - {"family", "table", "chain", "comment", "expr", "handle"} or not isinstance(rule.get("handle", 0), int):
            die("owned nft rule metadata changed")
        if not exact_owned_rule_expr(rule.get("expr"), expected, state["unit"]["ControlGroup"], retired_inode):
            die("owned nft rule expression changed")
    return doc


def verify_owned_text_listing(state: dict, raw: str, retired_inode: str | None = None) -> None:
    cgroup = state["unit"]["ControlGroup"]
    path = cgroup.lstrip("/")
    depth = len([p for p in cgroup.split("/") if p])
    selectors = [rf'"{re.escape(path)}"']
    if retired_inode is not None:
        if not re.fullmatch(r"[1-9][0-9]*", retired_inode): die("invalid retired cgroup inode")
        selectors.append(re.escape(retired_inode))
    selector = "(?:" + "|".join(selectors) + ")"
    expected = {x["comment"]: x for x in state.get("ownership", [])}
    if len(expected) != len(state.get("ownership", [])): die("persisted nft ownership is ambiguous")
    lines = [x.strip() for x in raw.splitlines() if x.strip()]
    if not lines or lines.pop(0) != f"table inet {state['table']} {{": die("nft textual ownership table differs")
    chains, rules = set(), set()
    while lines:
        line = lines.pop(0)
        if line == "}":
            if lines: die("nft textual ownership has trailing data")
            break
        m = re.fullmatch(r"chain (input|output) \{", line)
        if not m or m.group(1) in chains: die("nft textual ownership chain differs")
        chain = m.group(1); chains.add(chain)
        if not lines or lines.pop(0) != f"type filter hook {chain} priority -300; policy accept;": die("nft textual ownership base chain differs")
        while lines and lines[0] != "}":
            rule = lines.pop(0); found = None
            for comment, item in expected.items():
                field = "dport" if chain == "output" else "sport"
                pat = rf'socket cgroupv2 level {depth} {selector} {item["family"]} {item["direction"]} {re.escape(str(item["address"]))} tcp {field} {item["port"]} counter packets [0-9]+ bytes [0-9]+ drop comment "{re.escape(comment)}"'
                if item["chain"] == chain and re.fullmatch(pat, rule): found = comment; break
            if found is None or found in rules: die("nft textual ownership rule differs")
            rules.add(found)
        if not lines or lines.pop(0) != "}": die("nft textual ownership chain is unterminated")
    else: die("nft textual ownership table is unterminated")
    if chains != {"input", "output"} or rules != set(expected): die("nft textual ownership does not exactly match persisted ownership")


def same_identity(state: dict) -> bool:
    try:
        now = unit_properties()
    except Refuse:
        return False
    return all(now.get(k) == state["unit"].get(k) for k in ("MainPID", "MainPIDStartTime", "InvocationID", "ControlGroup", "ActiveEnterTimestampMonotonic", "CgroupInode", "Clients"))


def arm(kind: str, seconds: int) -> None:
    if os.geteuid() != 0 or sys.platform != "linux": die("requires Linux root")
    if seconds < 1 or seconds > MAX_DURATION: die("duration must be 1..300 seconds")
    canonical_host(); env = carrier(); dependencies = trusted_dependencies(env); unit = unit_properties()
    ips, port = dependencies[kind]
    refuse_uncovered_established_clients(unit, dependencies)
    token = secrets.token_hex(12); doc, ownership = nft_document(token, unit["ControlGroup"], ips, port)
    state = {"token": token, "kind": kind, "table": table(token), "deadline_monotonic": time.monotonic() + seconds,
             "unit": unit, "targets": ips, "port": port, "dependencies": dependencies,
             "nft": doc, "ownership": ownership, "status": "prepared"}
    state["rollback_executable"] = verify_installed_driver()
    with Locked(token):
        atomic_json(state_path(token), state)  # durable before either timer or nft change
    # All potentially slow calls happen before the final activation lock.
    # The scheduled service retries a lock timeout rather than treating it as a
    # successful rollback.
    nft = verified_system_binary("nft")
    if not nft_table_absent(nft, state["table"]):
        die("refusing collision with an existing nft table")
    run(nft, "--check", "-f", "-", input=doc)
    if not schedule(state, seconds):
        die("rollback cancellation/deadline won while timer was scheduled")
    if not same_identity(state):
        rollback(token)
        die("JuiceFS service identity drifted before activation")
    with Locked(token):
        state = load(token)
        if state.get("terminal_cancelled") or state.get("status") != "prepared" or time.monotonic() >= state["deadline_monotonic"]:
            die("rollback deadline/cancellation reached before activation")
        if not same_identity(state):
            die("JuiceFS service identity drifted before activation")
        # The only long operation under the token lock.  Its timeout is finite,
        # and the rollback transient service retries after a lock timeout.
        # Successful inventory is the only absence proof.  The create-table
        # command itself is exclusive; this second check closes the interval
        # between preflight and the bounded activation critical section.
        if not nft_table_absent(nft, state["table"]):
            die("refusing collision with an existing nft table before apply")
        run(nft, "-f", "-", input=doc)
        listing = run(nft, "-j", "list", "table", "inet", state["table"])
        verify_owned_listing(state, listing)
        verify_owned_text_listing(state, run(nft, "-nn", "list", "table", "inet", state["table"]))
        state["status"] = "armed"; atomic_json(state_path(token), state)
    print(token, flush=True)
    # Keep an independently scheduled timer as the kill-safe backstop, but do
    # not leave an active outage unobserved while this explicit task is alive.
    # Each observation takes/relinquishes the bounded token lock; rollback can
    # therefore always proceed after SIGKILL or a wedged command invocation.
    while time.monotonic() < state["deadline_monotonic"]:
        time.sleep(min(1.0, max(0.05, state["deadline_monotonic"] - time.monotonic())))
        with Locked(token):
            current = load(token)
            if current.get("terminal_cancelled"):
                return
            if not same_identity(current):
                # Release before taking rollback's lock; a restart or cgroup
                # drift is never a reason to preserve an outage rule.
                pass
            else:
                continue
        rollback(token)
        die("JuiceFS service identity drifted; rollback requested")
    rollback(token)


def rollback(token: str) -> None:
    with Locked(token):
        state = load(token)
        evidence: dict[str, object] = {"rollback_at_monotonic": time.monotonic()}
        try:
            nft = verified_system_binary("nft")
            listed = subprocess.run((nft, "-j", "list", "table", "inet", state["table"]), capture_output=True, text=True, timeout=COMMAND_TIMEOUT)
            if listed.returncode != 0:
                # A successful complete inventory is positive absence.  It is
                # idempotent for a second rollback, but a list error is never
                # converted into absence.
                if nft_table_absent(nft, state["table"]):
                    state["status"] = "rolled_back_before_activation" if state.get("status") == "prepared" else "rolled_back"
                    state["terminal_cancelled"] = True
                    state["rollback_evidence"] = evidence
                    atomic_json(state_path(token), state)
                    return
                die("cannot prove owned nft table absence")
            listing = listed.stdout
            inode = state.get("unit", {}).get("CgroupInode")
            if not isinstance(inode, str) or not re.fullmatch(r"[1-9][0-9]*", inode): die("invalid persisted cgroup inode for rollback")
            evidence["counters_before_delete"] = verify_owned_listing(state, listing, inode)
            verify_owned_text_listing(state, run(nft, "-nn", "list", "table", "inet", state["table"]), inode)
            run(nft, "delete", "table", "inet", state["table"])
            p = subprocess.run((nft, "list", "table", "inet", state["table"]), capture_output=True, text=True, timeout=COMMAND_TIMEOUT)
            if p.returncode == 0 or not nft_table_absent(nft, state["table"]): die("owned nft table remains after delete")
            state["status"] = "rolled_back"; state["terminal_cancelled"] = True
        except Exception as exc:
            state["status"] = "rollback_uncertain"; state["rollback_error"] = str(exc)
            atomic_json(state_path(token), state)
            raise
        state["rollback_evidence"] = evidence
        atomic_json(state_path(token), state)


def status(token: str) -> None:
    with Locked(token): print(json.dumps(load(token), sort_keys=True))


def main() -> int:
    p = argparse.ArgumentParser()
    s = p.add_subparsers(dest="cmd", required=True)
    a = s.add_parser("arm"); a.add_argument("kind", choices=("metadata", "object")); a.add_argument("--duration-seconds", required=True, type=int)
    for n in ("status", "rollback"): s.add_parser(n).add_argument("token")
    ns = p.parse_args()
    try:
        if ns.cmd == "arm": arm(ns.kind, ns.duration_seconds)
        elif ns.cmd == "rollback": rollback(ns.token)
        else: status(ns.token)
        return 0
    except (Refuse, OSError, ValueError, subprocess.SubprocessError) as exc:
        print("juicefs-outage: " + str(exc), file=sys.stderr); return 2

if __name__ == "__main__": raise SystemExit(main())
