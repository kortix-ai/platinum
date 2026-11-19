import json, math, hashlib
from pathlib import Path
R=Path('/tmp/pt-purge-fk-20261024-v3')
load=lambda n:json.loads((R/n).read_text())
model=load('baseline-state-main153-native.json'); pre=load('baseline-state-main153-native-preimages.json'); byid={x['id']:x for x in pre}
projection=[x.strip() for x in load('production-query-main153.json')['captured'][0]['sql'].split('RETURNING',1)[1].split(',')]
expected_return=sorted([{k:r[k] for k in projection} for r in pre],key=lambda x:x['id'])
children=sorted([{**r,**({'parent_id':None} if r['id'].startswith('pfk-child-') else {})} for r in model['children']],key=lambda x:x['id'])
retained=sorted([r for r in model['special'] if r['id'] in ['pfk-system45','pfk-young29']],key=lambda x:x['id'])
p95=lambda a:sorted(a)[math.ceil(.95*len(a))-1]
results=[]; seen=set(); all_writes=[]; total_deleted=0; refs=[]
for label in ['AA1','AA2','A1','B1','B2','A2']:
 raw=(R/(label+'.json')).read_bytes(); e=json.loads(raw); refs.append({'file':label+'.json','bytes':len(raw),'sha256':hashlib.sha256(raw).hexdigest()})
 assert len(e['traces'])==len(e['cleanup'])==20
 assert {x['name'] for x in e['cleanup']}=={x['name'] for x in e['traces']} and all(x['absent'] is True for x in e['cleanup'])
 ds=[]; ws=[]; lag=[]
 for sample,t in enumerate(e['traces']):
  assert t['sample']==sample and t['name'] not in seen; seen.add(t['name'])
  assert t['cloneSnapshot']==model and t['cloneStrategy']=='FILE_COPY' and t['nativeClone']['nativePrePostCheckpointWait'] is True
  assert t['nativeClone']['completed']<=t['readOnlyWarmup']['began']<=t['readOnlyWarmup']['completed']<=t['prepared']<=t['readinessBarrier']
  assert t['readOnlyWarmup']['rows']==200000 and t['readOnlyWarmup']['digest']==model['counts'][0]['digest']
  assert abs(t['start']-t['readinessBarrier']-100)<1e-6 and t['windowEnd']['scheduled']==t['start']+5000 and t['windowEnd']['observed']>=t['windowEnd']['scheduled']
  assert len(t['telemetry'])==4 and all(z['completed']<=t['readinessBarrier'] for z in t['telemetry'][:3]) and t['telemetry'][3]['began']>=t['windowEnd']['observed']
  assert len(t['writes'])==40; expected=[]; overlapping=[]
  for i,w in enumerate(sorted(t['writes'],key=lambda x:x['i'])):
   v={'id':f'pfk-{1000+i}','parent_id':'pfk-foreign-parent' if i%2 else None,'error_message':f'{label}:{sample}:{i}'}; expected.append(v)
   assert w['i']==i and w['id']==v['id'] and w['parent']==v['parent_id'] and w['value']==v['error_message']
   assert w['returned']==w['readback']==[v] and w['ok'] is True and w['returnOracle'] is True and w['readbackOracle'] is True
   assert w['scheduled']==t['start']+i*50 and w['scheduled']<=w['began']<=w['updateCompleted']<=w['readbackBegan']<=w['completed']
   assert w['began']-w['scheduled']<=100 and w['completed']-w['scheduled']<=4000
   ws.append(w['completed']-w['began']); lag.append(w['began']-w['scheduled']); all_writes.append(w)
   if w['began']<t['deletion']['completed'] and w['updateCompleted']>t['deletion']['began']: overlapping.append(i)
  assert t['endState']==sorted(expected,key=lambda x:x['id']) and overlapping and sorted(overlapping)==sorted(t['overlapWrites'])
  d=t['deletion']; assert d['ok'] is True and d['scheduled']==t['start']+500 and 0<=d['began']-d['scheduled']<=100 and d['completed']-d['scheduled']<=4000
  assert sorted(d['returned'],key=lambda x:x['id'])==expected_return; ds.append(d['completed']-d['began']); total_deleted+=len(d['returned'])
  o=t['oracle']; assert sorted(o['ids'])==sorted(byid) and not o['absent'] and o['children']==children and o['retained']==retained
  legacy=[x for x in o['audit'] if not x['hard_deleted']]; hard=[x for x in o['audit'] if x['hard_deleted']]
  assert legacy==model['audit'] and len(hard)==19 and {x['sandbox_id'] for x in hard}==set(byid)
  for a in hard:
   before=byid[a['sandbox_id']]
   for k in ['org_id','deleted_at','error_message','last_backup_at','archive_s3_key','archive_s3_bucket','backup_s3_key','backup_s3_bucket','snap_refs_rootfs_key','snap_refs_mem_key','snap_refs_sidecar_key','snap_refs_descriptor_key','snap_refs_bucket']: assert a[k]==before[k],(label,sample,k)
   assert a['prev_state']==before['state'] and a['new_state'] is None and a['had_backup']==(before['backup_s3_key'] is not None)
  assert len({x['txid'] for x in hard})==1
 assert len(ds)==20 and len(ws)==800 and p95(ws)<=50
 results.append({'label':label,'samples':20,'verifiedMutations':800,'deletedParents':380,'deleteP95Ms':p95(ds),'writerP95Ms':p95(ws),'maxWriterDispatchLagMs':max(lag),'independentDatabaseAbsenceReceipts':20})
v={x['label']:x for x in results}; aa=max(v['AA1']['deleteP95Ms'],v['AA2']['deleteP95Ms'])/min(v['AA1']['deleteP95Ms'],v['AA2']['deleteP95Ms']); assert aa<=1.25
pairs=[]
for a,b in [('A1','B1'),('A2','B2')]:
 improvement=1-v[b]['deleteP95Ms']/v[a]['deleteP95Ms']; assert improvement>=.5 and v[b]['writerP95Ms']<=max(20,v[a]['writerP95Ms']*1.25)
 pairs.append({'reference':a,'candidate':b,'lowerFraction':improvement,'writerGuardLimitMs':max(20,v[a]['writerP95Ms']*1.25)})
assert len(seen)==120 and len(all_writes)==4800 and total_deleted==2280
out={'scope':'Independent data-only replay, native timestamp strings unchanged; DB DELETE component, isolated 5s windows, first 2s 20/s burst; no API/S3/fleet claim.','epochs':results,'aaP95Ratio':aa,'pairs':pairs,'windows':len(seen),'verifiedMutations':len(all_writes),'deletedParents':total_deleted,'sourceRefs':refs,'acceptedScopedReplay':True}
Path('/tmp/platinum-purge-v3-independent-replay.json').write_text(json.dumps(out,indent=2)+'\n')
print(json.dumps(out,indent=2))
