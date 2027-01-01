import subprocess, pathlib, time, json, sys, hashlib
proof=pathlib.Path('/tmp/pt-purge-fk-20261024-v3')
if not (proof/'parent-comparison-approval.json').exists(): raise SystemExit('Explicit parent source/smoke/quiet approval required')
binding=json.loads((proof/'final-source-binding.json').read_text())
for filename,expected in binding['hashes'].items():
    if hashlib.sha256(pathlib.Path(filename).read_bytes()).hexdigest()!=expected: raise SystemExit('Frozen source changed: '+filename)
base=['docker','run','--rm','--network','pt-pfkv3-net','--cpus','1','--memory','1g','-v','/Users/vukasinkubet/dev:/Users/vukasinkubet/dev:ro','-v',str(proof)+':/proof','oven/bun@sha256:9114c058aeae42162ee16dd5084b95fe9473970bb6bcb5b232ab1630f0546895','bun','/proof/harness.mjs']
def run(mode,*args):
    cmd=base+[mode,*args];started=time.time();r=subprocess.run(cmd,text=True,capture_output=True)
    (proof/('comparison-'+mode+'-'+('-'.join(args) or str(int(started)))+'.log.json')).write_text(json.dumps({'command':cmd,'started':started,'completed':time.time(),'exit':r.returncode,'stdout':r.stdout,'stderr':r.stderr},indent=2));print(mode,*args,'exit',r.returncode,flush=True)
    if r.returncode: raise SystemExit(r.returncode)
def analyze(mode,*args):
    cmd=[sys.executable,str(proof/'analyze.py'),mode,*args];r=subprocess.run(cmd,text=True,capture_output=True)
    (proof/('analysis-'+mode+'-'+('-'.join(args) or 'final')+'.log.json')).write_text(json.dumps({'command':cmd,'exit':r.returncode,'stdout':r.stdout,'stderr':r.stderr},indent=2));print(r.stdout,r.stderr,flush=True)
    if r.returncode: raise SystemExit(r.returncode)
candidate_active=False
try:
    run('epoch','AA1');analyze('epoch','AA1')
    run('epoch','AA2');analyze('epoch','AA2');analyze('aa')
    run('plan','baseline');run('epoch','A1');analyze('epoch','A1')
    run('add');candidate_active=True;run('plan','candidate')
    run('epoch','B1');analyze('epoch','B1')
    run('epoch','B2');analyze('epoch','B2')
    run('drop');candidate_active=False
    run('epoch','A2');analyze('epoch','A2');run('plan','reversal')
    analyze('abba')
finally:
    if candidate_active: run('drop')
