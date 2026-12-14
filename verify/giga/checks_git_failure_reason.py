"""KRTX-3840: replay the candidate's fixed-vocabulary diagnostic on a disposable live guest.

This never reconfigures a host or reads tenant builds. The command-boundary Go
regression covers dispatch/Sentry/completion wiring; this check runs the same
candidate reason function against real Git stderr through create/files/exec.
It is not proof that a deployed host has enabled the switch.
"""
import base64
from pathlib import Path
from core import Fail, check

SOURCE = Path(__file__).resolve().parents[2] / "hosts/host-agent/cmd/host-agent/git_failure_reason.go"
DRIVER = r'''package main
import("encoding/json";"fmt";"os";"os/exec";"path/filepath")
func main(){
 d,e:=os.MkdirTemp("","pdev-git-reason-");if e!=nil{panic(e)};defer os.RemoveAll(d)
 repo:=filepath.Join(d,"repo");if o,e:=exec.Command("git","init",repo).CombinedOutput();e!=nil{panic(string(o))}
 for i,c:=range []struct{repo,ref,want string}{
  {repo,"pdev-missing-ref","ref_missing"},
  {filepath.Join(d,"absent"),"","repository_missing_or_denied"},
 }{
  args:=[]string{"clone","--depth","1","--single-branch"};if c.ref!=""{args=append(args,"--branch",c.ref)}
  args=append(args,"--",c.repo,filepath.Join(d,fmt.Sprint(i)))
  out,e:=exec.Command("git",args...).CombinedOutput();if e==nil{panic("negative clone succeeded")}
  result:=map[string]any{"buildLogs":string(out)}
  msg:="git clone failed (private repo without/with a bad token, or ref missing): "+e.Error()
  on:=json.RawMessage(`{"gitCloneFailureReason":true}`)
  if got:=gitCloneFailureReason("template.build_from_git",on,msg,result);got!=c.want{panic(fmt.Sprintf("reason=%q want=%q",got,c.want))}
  if got:=gitCloneFailureReason("template.build_from_git",nil,msg,result);got!=""{panic("default-on")}
  fmt.Println(c.want,"exit=128 default-off=unchanged")
 }
 fmt.Println("git-reason-live: 2 passed")
}
'''


@check("template.git_failure_reason_candidate", "template", kind="correctness", cost="heavy")
def candidate_reason(ctx):
    """The candidate Go function returns 2 safe reasons from real Git failures in a fresh live guest."""
    if not SOURCE.is_file():
        raise Fail("candidate has no Git failure reason source")
    sid, _ = ctx.create(name=f"pdev-krtx-3840-{ctx.run_id[-12:]}", shape=(1, 512, 4))
    ctx.exec(sid, "command -v go >/dev/null && command -v git >/dev/null || "
                  "(apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq golang-go git)",
             timeout_ms=300000)
    ctx.exec(sid, "mkdir -p /tmp/pdev-git-reason")
    for name, data in (("reason.go", SOURCE.read_bytes()), ("main.go", DRIVER.encode())):
        encoded = base64.b64encode(data).decode()
        ctx.exec(sid, f"base64 -d > /tmp/pdev-git-reason/{name} <<'B64'\n{encoded}\nB64")
    out, _, _ = ctx.exec(sid, "cd /tmp/pdev-git-reason && GOMAXPROCS=2 go run reason.go main.go", timeout_ms=300000)
    if "git-reason-live: 2 passed" not in out:
        raise Fail("candidate Git reason replay did not pass")
    ctx.note("candidate source replay, not deployed host flag proof; 2 safe reasons; default-off unchanged")
    ctx.metric("safe_git_reasons", 2)
