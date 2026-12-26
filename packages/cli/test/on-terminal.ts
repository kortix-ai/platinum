// Runs a command on a real terminal, answers its one question, and returns what showed and the exit code.
const PY = `import json,os,pty,sys
reply=sys.argv[1].encode(); pid,fd=pty.fork()
if pid==0: os.execvp(sys.argv[2],sys.argv[2:])
out=b''
while True:
    try: b=os.read(fd,4096)
    except OSError: break
    if not b: break
    out+=b
    if reply and b'[y/N]' in out: os.write(fd,reply); reply=b''
print(json.dumps({'shown':out.decode(),'code':os.waitstatus_to_exitcode(os.waitpid(pid,0)[1])}))`;

export async function onTerminal(reply: string, argv: string[], env: Record<string, string | undefined>): Promise<{ shown: string; code: number }> {
  const p = Bun.spawn(['python3', '-c', PY, reply, ...argv], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return out ? JSON.parse(out) : { shown: err, code: -1 };
}
