import os, pathlib, select, subprocess, sys
proof=pathlib.Path('/tmp/pt-purge-fk-20261024-v2')
fd=os.open(proof,os.O_RDONLY);kq=select.kqueue()
kq.control([select.kevent(fd,filter=select.KQ_FILTER_VNODE,flags=select.KQ_EV_ADD|select.KQ_EV_CLEAR,fflags=select.KQ_NOTE_WRITE|select.KQ_NOTE_EXTEND)],0,0)
print('WAITING_EXPLICIT_V2_APPROVAL',flush=True)
while not ((proof/'parent-comparison-approval.json').exists() and (proof/'final-source-binding.json').exists()):kq.control(None,1,None)
kq.close();os.close(fd)
raise SystemExit(subprocess.run([sys.executable,str(proof/'run-comparisons.py')]).returncode)
