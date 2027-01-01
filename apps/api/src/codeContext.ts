// Code contexts: POST /v1/sandboxes/:id/run-code with `context` runs Python in a
// long-lived interpreter inside the guest, so variables, imports and loaded data
// persist from one call to the next, and the answer carries rich results (the
// last expression as text/plain, text/html, image/png; matplotlib figures).
//
// The interpreter (KERNEL_PY) is a managed process (procStart), one per context,
// listening on /run/pt-code/<context>.sock. Each call runs CLIENT_PY through the
// ordinary exec RPC, which sends the cell over that socket and prints the reply.
// Being a process, the interpreter is part of the sandbox's memory: a stop that
// saves memory brings it back with its state, a cold boot (or `reset`) starts it
// fresh, and the answer says which with `context_started`.
//
// Both scripts ship in argv (`python3 -c`), so nothing is written to the guest's
// disk. A lock file keeps two racing first calls from starting two interpreters.

/** A context name: what the socket and the pid file are named after. */
export const CODE_CONTEXT_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** Interpreters one sandbox may run at once. */
export const CODE_CONTEXTS_MAX = 8;
/** The client's exit when no interpreter listens: the API starts one and calls again. */
export const CLIENT_NO_KERNEL = 75;
/** The client's exit when the interpreter closed the socket without a reply (it died). */
export const CLIENT_KERNEL_DIED = 76;
/** How long the second client call waits for a just-started interpreter's socket, in seconds. */
export const KERNEL_START_WAIT_S = 8;
/** Largest cell a context takes: it travels base64 in one argv string (128 KiB per string on Linux). */
export const CONTEXT_CODE_MAX = 64 * 1024;
/** Kept back from the call's deadline so the client can interrupt the cell and still report. */
export const CONTEXT_INTERRUPT_GRACE_MS = 6_000;

/** The client's argv for one cell. */
export function clientArgv(name: string, code: string, timeoutMs: number, waitS: number): string[] {
  const cellS = Math.max(1, Math.floor((timeoutMs - CONTEXT_INTERRUPT_GRACE_MS) / 1000));
  return ['python3', '-c', CLIENT_PY, name, Buffer.from(code, 'utf8').toString('base64'), String(cellS), String(waitS)];
}

export const KERNEL_PY = "# Platinum code context: one long-lived Python namespace behind a unix socket.\n# Started by the control plane as a managed process (POST /run-code with `context`).\n# One request at a time: {\"code\": str} -> {\"stdout\", \"stderr\", \"results\", \"error\"}.\nimport ast, base64, contextlib, fcntl, io, json, linecache, os, signal, socket, sys, traceback\n\nNAME = sys.argv[1]\nDIR = os.environ.get(\"PT_CODE_DIR\", \"/run/pt-code\")\nSOCK = os.path.join(DIR, NAME + \".sock\")\nOUT_MAX = 1 << 20          # stdout / stderr kept per call\nRESULTS_MAX = 4 << 20      # result payload bytes per call\n\nos.makedirs(DIR, mode=0o700, exist_ok=True)\nos.environ.setdefault(\"MPLBACKEND\", \"Agg\")\nns = {\"__name__\": \"__main__\", \"__builtins__\": __builtins__}\n\ndef rich(obj):\n    \"\"\"MIME bundles for one value, in the order a client should prefer them.\"\"\"\n    out = []\n    for meth, mime in ((\"_repr_png_\", \"image/png\"), (\"_repr_html_\", \"text/html\"), (\"_repr_markdown_\", \"text/markdown\")):\n        f = getattr(obj, meth, None)\n        if callable(f):\n            try:\n                v = f()\n            except Exception:\n                continue\n            if v is None:\n                continue\n            if mime == \"image/png\" and isinstance(v, (bytes, bytearray)):\n                v = base64.b64encode(bytes(v)).decode()\n            out.append({\"type\": mime, \"data\": v})\n    out.append({\"type\": \"text/plain\", \"data\": repr(obj)})\n    return out\n\ndef figures():\n    plt = sys.modules.get(\"matplotlib.pyplot\")\n    if plt is None:\n        return []\n    out = []\n    for n in plt.get_fignums():\n        buf = io.BytesIO()\n        try:\n            plt.figure(n).savefig(buf, format=\"png\", bbox_inches=\"tight\")\n            out.append({\"type\": \"image/png\", \"data\": base64.b64encode(buf.getvalue()).decode()})\n        except Exception:\n            pass\n    plt.close(\"all\")\n    return out\n\ndef run(code):\n    linecache.cache[\"<cell>\"] = (len(code), None, code.splitlines(True), \"<cell>\")\n    so, se = io.StringIO(), io.StringIO()\n    results, error = [], None\n    try:\n        tree = ast.parse(code, \"<cell>\", \"exec\")\n        last = tree.body[-1] if tree.body and isinstance(tree.body[-1], ast.Expr) else None\n        if last is not None:\n            tree.body = tree.body[:-1]\n        with contextlib.redirect_stdout(so), contextlib.redirect_stderr(se):\n            exec(compile(tree, \"<cell>\", \"exec\"), ns)\n            if last is not None:\n                value = eval(compile(ast.Expression(last.value), \"<cell>\", \"eval\"), ns)\n                if value is not None:\n                    ns[\"_\"] = value\n                    results.extend(rich(value))\n    except BaseException as e:  # KeyboardInterrupt from a timeout included\n        if isinstance(e, SystemExit):\n            error = {\"name\": \"SystemExit\", \"value\": str(e.code), \"traceback\": \"\"}\n        else:\n            te = traceback.TracebackException.from_exception(e)\n            # Only the cell's own frames: the kernel runs as `python3 -c`, so its frames are \"<string>\".\n            te.stack = traceback.StackSummary.from_list([f for f in te.stack if f.filename != \"<string>\"])\n            error = {\"name\": type(e).__name__, \"value\": str(e), \"traceback\": \"\".join(te.format())}\n    results = figures() + results\n    size, kept = 0, []\n    for r in results:\n        size += len(r[\"data\"])\n        if size > RESULTS_MAX:\n            break\n        kept.append(r)\n    return {\"stdout\": so.getvalue()[-OUT_MAX:], \"stderr\": se.getvalue()[-OUT_MAX:], \"results\": kept, \"error\": error,\n            \"results_truncated\": len(kept) < len(results)}\n\ndef main():\n    # One kernel per context: a second start that lost a race exits and the client reaches the first.\n    lock = open(os.path.join(DIR, NAME + \".lock\"), \"w\")\n    try:\n        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)\n    except OSError:\n        sys.exit(0)\n    with contextlib.suppress(FileNotFoundError):\n        os.unlink(SOCK)\n    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)\n    srv.bind(SOCK)\n    os.chmod(SOCK, 0o600)\n    srv.listen(8)\n    with open(os.path.join(DIR, NAME + \".pid\"), \"w\") as f:\n        f.write(str(os.getpid()))\n    signal.signal(signal.SIGINT, signal.default_int_handler)\n    while True:\n        try:\n            conn, _ = srv.accept()\n        except KeyboardInterrupt:\n            continue\n        with conn:\n            try:\n                buf = b\"\"\n                while not buf.endswith(b\"\\n\"):\n                    chunk = conn.recv(1 << 16)\n                    if not chunk:\n                        break\n                    buf += chunk\n                req = json.loads(buf or b\"{}\")\n                conn.sendall(b\"\\x01\")   # this request is running now: its client may interrupt it\n                reply = run(req.get(\"code\", \"\"))\n            except KeyboardInterrupt:\n                reply = {\"stdout\": \"\", \"stderr\": \"\", \"results\": [], \"error\": {\"name\": \"KeyboardInterrupt\", \"value\": \"\", \"traceback\": \"\"}}\n            except Exception as e:\n                reply = {\"stdout\": \"\", \"stderr\": \"\", \"results\": [], \"error\": {\"name\": type(e).__name__, \"value\": str(e), \"traceback\": \"\"}}\n            with contextlib.suppress(OSError):\n                conn.sendall(json.dumps(reply).encode() + b\"\\n\")\n\nmain()\n";

export const CLIENT_PY = "# Platinum code context client: send one cell to the context's kernel and print its reply as JSON.\n# argv: name, base64 code, cell timeout seconds, seconds to wait for the socket.\n# Exit 75 = no kernel listening (the caller starts one); 76 = the kernel closed without replying.\nimport base64, json, os, signal, socket, sys, time\nname, code, timeout = sys.argv[1], base64.b64decode(sys.argv[2]).decode(), float(sys.argv[3])\nwait_s = float(sys.argv[4]) if len(sys.argv) > 4 else 0.0\nDIR = os.environ.get(\"PT_CODE_DIR\", \"/run/pt-code\")\nsock = os.path.join(DIR, name + \".sock\")\ndeadline = time.time() + wait_s\nwhile True:\n    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)\n    try:\n        s.connect(sock)\n        break\n    except OSError:\n        s.close()\n        if time.time() >= deadline:\n            sys.exit(75)\n        time.sleep(0.05)\ns.sendall(json.dumps({\"code\": code}).encode() + b\"\\n\")\nend = time.time() + timeout\n\ndef out(reply):\n    sys.stdout.write(json.dumps(reply))\n    sys.exit(0)\n\ndef empty(**kw):\n    return dict({\"stdout\": \"\", \"stderr\": \"\", \"results\": [], \"error\": None}, **kw)\n\n# The kernel serves one cell at a time and sends one byte when it starts ours. Until then\n# this call is queued behind another, and its deadline must never interrupt that one.\ntry:\n    s.settimeout(max(0.1, end - time.time()))\n    ack = s.recv(1)\nexcept socket.timeout:\n    out(empty(error={\"name\": \"ContextBusy\", \"value\": \"another cell was still running in this context\", \"traceback\": \"\"}, timed_out=True))\nif not ack:\n    sys.exit(76)\nbuf = b\"\"\ntry:\n    while not buf.endswith(b\"\\n\"):\n        s.settimeout(max(0.1, end - time.time()))\n        chunk = s.recv(1 << 16)\n        if not chunk:\n            break\n        buf += chunk\nexcept socket.timeout:\n    try:\n        os.kill(int(open(os.path.join(DIR, name + \".pid\")).read()), signal.SIGINT)\n    except Exception:\n        pass\n    s.settimeout(5)\n    try:\n        while not buf.endswith(b\"\\n\"):\n            chunk = s.recv(1 << 16)\n            if not chunk:\n                break\n            buf += chunk\n    except socket.timeout:\n        pass\n    reply = json.loads(buf) if buf.endswith(b\"\\n\") else empty()\n    reply[\"timed_out\"] = True\n    out(reply)\nif not buf.endswith(b\"\\n\"):\n    sys.exit(76)\nsys.stdout.write(buf.decode().strip())\n";

/** Interpreters running in the sandbox, for the CODE_CONTEXTS_MAX check before a start. */
export const COUNT_CONTEXTS_SH = 'ls /run/pt-code/*.sock 2>/dev/null | wc -l';

/** Stop one context's interpreter and remove its socket, so the next call starts it fresh. */
export function resetContextSh(name: string): string {
  if (!CODE_CONTEXT_RE.test(name)) throw new Error('invalid context name');
  // Only a pid whose command line IS a code-context interpreter: on a guest whose /run
  // survived a cold boot, the file can name a pid that now belongs to something else.
  return `p=$(cat /run/pt-code/${name}.pid 2>/dev/null); `
       + `[ -n "$p" ] && tr '\\0' ' ' < /proc/$p/cmdline 2>/dev/null | grep -q 'Platinum code context' && kill -9 "$p" 2>/dev/null; `
       + `rm -f /run/pt-code/${name}.sock /run/pt-code/${name}.pid; true`;
}

export type CellResult = { type: string; data: string };
export type CellReply = {
  stdout: string; stderr: string; results: CellResult[];
  error: { name: string; value: string; traceback: string } | null;
  results_truncated?: boolean; timed_out?: boolean;
};

/** The client's stdout as a reply, or null when it is not one. */
export function parseCellReply(stdout: string): CellReply | null {
  try {
    const r = JSON.parse(stdout);
    if (!r || typeof r !== 'object' || !Array.isArray(r.results)) return null;
    return {
      stdout: String(r.stdout ?? ''), stderr: String(r.stderr ?? ''),
      results: r.results.filter((x: any) => x && typeof x.type === 'string' && typeof x.data === 'string'),
      error: r.error && typeof r.error === 'object'
        ? { name: String(r.error.name ?? ''), value: String(r.error.value ?? ''), traceback: String(r.error.traceback ?? '') }
        : null,
      results_truncated: !!r.results_truncated, timed_out: !!r.timed_out,
    };
  } catch { return null; }
}
