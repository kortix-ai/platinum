import os, pathlib, select, subprocess, sys
proof=pathlib.Path('/tmp/pt-purge-fk-20261024')
fd=os.open(proof,os.O_RDONLY)
kq=select.kqueue()
change=select.kevent(fd,filter=select.KQ_FILTER_VNODE,flags=select.KQ_EV_ADD|select.KQ_EV_CLEAR,fflags=select.KQ_NOTE_WRITE|select.KQ_NOTE_EXTEND)
kq.control([change],0,0)
print('WAITING_QUIET_APPROVAL',flush=True)
while not ((proof/'quiet-approval.json').exists() and (proof/'preregistration-final-source-amendment.json').exists()):
    kq.control(None,1,None)
kq.close();os.close(fd)
raise SystemExit(subprocess.run([sys.executable,str(proof/'run-comparisons.py')]).returncode)
