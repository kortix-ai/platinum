// Runs a command on a real terminal, answers what it asks, and returns what showed and the exit code. `replies`: one to
// its [y/N], or for each question the end of it and the answer, in their order.
const PY = `import json,os,pty,sys
asks=json.loads(sys.argv[1]); seen=0; pid,fd=pty.fork()
if pid==0: os.execvp(sys.argv[2],sys.argv[2:])
out=b''
while True:
    try: b=os.read(fd,4096)
    except OSError: break
    if not b: break
    out+=b
    if asks and asks[0][0].encode() in out[seen:]: seen=len(out); os.write(fd,asks.pop(0)[1].encode())
print(json.dumps({'shown':out.decode(),'code':os.waitstatus_to_exitcode(os.waitpid(pid,0)[1])}))`;

export async function onTerminal(replies: string | [ask: string, reply: string][], argv: string[], env: Record<string, string | undefined>): Promise<{ shown: string; code: number }> {
  const p = Bun.spawn(['python3', '-c', PY, JSON.stringify(typeof replies === 'string' ? [['[y/N]', replies]] : replies), ...argv], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return out ? JSON.parse(out) : { shown: err, code: -1 };
}
