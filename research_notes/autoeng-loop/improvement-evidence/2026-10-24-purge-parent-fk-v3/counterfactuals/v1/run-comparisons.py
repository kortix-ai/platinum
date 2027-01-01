import subprocess, pathlib, time, json, sys, hashlib
proof=pathlib.Path('/tmp/pt-purge-fk-20261024')
if not (proof/'quiet-approval.json').exists(): raise SystemExit('Explicit parent quiet approval required')
if not (proof/'preregistration-final-source-amendment.json').exists(): raise SystemExit('Final production projection binding required')
if not (proof/'preregistration-audit154-amendment.json').exists(): raise SystemExit('Common audit154 schema/trigger/model binding required')
base=['docker','run','--rm','--network','pt-pfk-net','--cpus','1','--memory','1g','-v','/Users/vukasinkubet/dev:/Users/vukasinkubet/dev:ro','-v',str(proof)+':/proof','oven/bun@sha256:9114c058aeae42162ee16dd5084b95fe9473970bb6bcb5b232ab1630f0546895','bun','/proof/harness.ts']
def run(mode,*args):
    started=time.time();cmd=base+[mode,*args];r=subprocess.run(cmd,text=True,capture_output=True)
    (proof/('comparison-'+mode+'-'+('-'.join(args) or str(int(started)))+'.log.json')).write_text(json.dumps({'command':cmd,'started':started,'completed':time.time(),'exit':r.returncode,'stdout':r.stdout,'stderr':r.stderr},indent=2))
    print(mode,*args,'exit',r.returncode,flush=True)
    if r.returncode: raise SystemExit(r.returncode)
def analyze(mode):
    r=subprocess.run([sys.executable,str(proof/'analyze.py'),mode],text=True,capture_output=True)
    (proof/('analysis-'+mode+'.log.json')).write_text(json.dumps({'exit':r.returncode,'stdout':r.stdout,'stderr':r.stderr},indent=2));print(r.stdout,r.stderr,flush=True)
    if r.returncode: raise SystemExit(r.returncode)
run('epoch','AA1');run('epoch','AA2');analyze('aa')
run('plan','baseline');run('epoch','A1')
run('add');run('plan','candidate')
run('epoch','B1');run('epoch','B2')
run('drop');run('epoch','A2');run('plan','reversal')
analyze('abba')
