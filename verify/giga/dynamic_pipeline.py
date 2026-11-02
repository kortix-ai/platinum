"""Actual stdin/stdout jobs: partial failure cannot replace a good artifact.

Client-owned manifests prove bytes and modes independently of guest observations.
Child processes are bounded and reaped inside the exec, never left as daemons.
"""
import json

_INPUT_BYTES = 8193
_NEXT_PREFIX = b"\x00next:"

_RECIPES = (
    ("binary", 1, "reverse", False), ("utf8", 255, "reverse", True), ("zeros", 4096, "reverse", False),
    ("binary", 1, "indexed_xor", False), ("lines", 255, "indexed_xor", True), ("utf8", 4096, "indexed_xor", True),
    ("binary", 1, "hex", True), ("zeros", 255, "hex", False), ("lines", 4096, "hex", True),
)


def parameters():
    for encoding, chunk, transform, cycle in _RECIPES:
        yield dict(encoding=encoding, chunk=chunk, transform=transform, cycle=cycle)


def _inputs(params):
    import dynamic_cases as d
    first = d._bytes(params["encoding"], _INPUT_BYTES)
    return first, _NEXT_PREFIX + first[len(_NEXT_PREFIX):]


def _expected(data, params):
    output = bytearray()
    for index, offset in enumerate(range(0, len(data), params["chunk"])):
        part = data[offset:offset + params["chunk"]]
        if params["transform"] == "reverse":
            output.extend(part[::-1])
        elif params["transform"] == "indexed_xor":
            output.extend(value ^ (index % 251) for value in part)
        else:
            output.extend(part.hex().encode("ascii"))
    return bytes(output)


def semantic_inputs(params):
    import dynamic_cases as d
    return {"input_pattern_hex": d._pattern(params["encoding"]).hex(), "input_bytes": _INPUT_BYTES,
            "replacement_prefix_hex": _NEXT_PREFIX.hex(), "replacement_prefix_bytes": len(_NEXT_PREFIX),
            "transport": "binary stdin/stdout", "chunk_bytes": params["chunk"], "transform": params["transform"],
            "fail_after_chunks": 1, "old_output_hex": b"last-good:\x00".hex(), "modes": [0o600, 0o640],
            "operations": ["api_upload", "process_failure", "verify_old_publication",
                           *(["stop_start", "verify_old_publication"] if params["cycle"] else []),
                           "api_replace_input", "process_success", "verify_new_publication",
                           *(["stop_start", "verify_new_publication"] if params["cycle"] else [])]}


def _command(root, params, fail):
    producer = (
        "import os,sys\n"
        "try:\n"
        " with open(sys.argv[1],'rb') as src:\n"
        "  for data in iter(lambda:src.read(int(sys.argv[2])),b''): sys.stdout.buffer.write(data)\n"
        "  sys.stdout.buffer.flush()\n"
        "except BrokenPipeError: os._exit(19)\n")
    consumer = (
        "import binascii,json,os,sys\n"
        "stage,kind,chunk,fail=sys.argv[1],sys.argv[2],int(sys.argv[3]),sys.argv[4]=='1'\n"
        "count=consumed=0\n"
        "with open(stage,'xb',buffering=0) as dst:\n"
        " os.fchmod(dst.fileno(),0o640)\n"
        " for data in iter(lambda:sys.stdin.buffer.read(chunk),b''):\n"
        "  if kind=='reverse': result=bytes(reversed(data))\n"
        "  elif kind=='indexed_xor': result=bytes(value^(count%251) for value in data)\n"
        "  else: result=binascii.hexlify(data)\n"
        "  dst.write(result); count+=1; consumed+=len(data)\n"
        "  if fail: break\n"
        " os.fsync(dst.fileno())\n"
        "print(json.dumps({'chunks':count,'bytes_read':consumed})); sys.exit(17 if fail else 0)\n")
    controller = (
        "import json,os,subprocess,sys\n"
        f"root={root!r}; producer_source={producer!r}; consumer_source={consumer!r}\n"
        f"chunk={params['chunk']}; transform={params['transform']!r}; fail={fail!r}\n"
        "producer=consumer=None\n"
        "try:\n"
        " producer=subprocess.Popen([sys.executable,'-c',producer_source,root+'/input.bin',str(chunk)],stdout=subprocess.PIPE,stderr=subprocess.PIPE)\n"
        " consumer=subprocess.Popen([sys.executable,'-c',consumer_source,root+'/staged.bin',transform,str(chunk),'1' if fail else '0'],stdin=producer.stdout,stdout=subprocess.PIPE,stderr=subprocess.PIPE)\n"
        " producer.stdout.close(); producer.stdout=None\n"
        " output,errors=consumer.communicate(timeout=3); producer.wait(timeout=3)\n"
        " producer_errors=producer.stderr.read(); producer.stderr.close()\n"
        " result=json.loads(output)\n"
        " result.update(producer_exit=producer.returncode,consumer_exit=consumer.returncode,stderr_bytes=len(errors)+len(producer_errors))\n"
        " if producer.returncode==0 and consumer.returncode==0:\n"
        "  os.replace(root+'/staged.bin',root+'/output.bin')\n"
        " else: os.unlink(root+'/staged.bin')\n"
        " fd=os.open(root,os.O_RDONLY)\n"
        " try: os.fsync(fd)\n"
        " finally: os.close(fd)\n"
        " print(json.dumps(result))\n"
        "finally:\n"
        " for child in (consumer,producer):\n"
        "  if child is not None:\n"
        "   if child.poll() is None: child.kill()\n"
        "   child.wait(timeout=2)\n"
        "   for stream in (child.stdin,child.stdout,child.stderr):\n"
        "    if stream is not None: stream.close()\n")
    return controller


def _pipeline(fixture, sid, params, fail):
    import dynamic_cases as d
    observed = fixture.guest(sid, _command(fixture.root, params, fail))
    expected = {"chunks": 1 if fail else (_INPUT_BYTES + params["chunk"] - 1) // params["chunk"],
                "bytes_read": min(_INPUT_BYTES, params["chunk"]) if fail else _INPUT_BYTES,
                "consumer_exit": 17 if fail else 0, "stderr_bytes": 0}
    if (not isinstance(observed, dict) or any(type(observed.get(key)) is not int or observed[key] != value
                                            for key, value in expected.items())
            or type(observed.get("producer_exit")) is not int
            or observed["producer_exit"] not in ((0, 19) if fail else (0,))):
        raise d.Mismatch("pipeline_execution", operation="pipeline", expected=expected,
                         observed={"response": d._content_summary(json.dumps(observed, sort_keys=True))})
    fixture.observe({"kind": "pipeline", "chunks": observed["chunks"], "bytes_read": observed["bytes_read"]})
    fixture.metrics["pipeline_chunks"] = fixture.metrics.get("pipeline_chunks", 0) + observed["chunks"]


def run(fixture, sid, params):
    first, second = _inputs(params)
    manifest = {"": {"kind": "dir", "mode": 0o750},
                "input.bin": {"kind": "file", "mode": 0o600, "data": first},
                "output.bin": {"kind": "file", "mode": 0o600, "data": b"last-good:\x00"}}
    for rel in ("input.bin", "output.bin"):
        entry = manifest[rel]
        fixture.put(sid, fixture.root + "/" + rel, entry["data"], entry["mode"])
    fixture.verify(sid, manifest)
    _pipeline(fixture, sid, params, True)
    fixture.verify(sid, manifest)
    if params["cycle"]:
        fixture.cycle(sid)
        fixture.verify(sid, manifest)
    fixture.put(sid, fixture.root + "/input.bin", second, 0o600)
    manifest["input.bin"]["data"] = second
    fixture.verify(sid, manifest)
    _pipeline(fixture, sid, params, False)
    manifest["output.bin"] = {"kind": "file", "mode": 0o640, "data": _expected(second, params)}
    fixture.verify(sid, manifest)
    if params["cycle"]:
        fixture.cycle(sid)
        fixture.verify(sid, manifest)
