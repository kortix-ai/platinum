import sys,json
for l in sys.stdin:
  try: r=json.loads(l)
  except: print(l.rstrip()[:200]); continue
  print(r['target'],r['mode'],r['input'],r.get('extra','')[:30],'ok=',r.get('ok'),r.get('kind'),'clicks',r.get('clicks'),r.get('ms'),'clr',r.get('cfClearance'),r.get('error') or '','reload:',r.get('afterReload'),'|',(r.get('body') or '')[:70],'|',(r.get('widgetText') or '')[:40])
