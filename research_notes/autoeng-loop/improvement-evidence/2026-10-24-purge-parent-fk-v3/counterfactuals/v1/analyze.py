import json, math, pathlib, sys
p=pathlib.Path('/tmp/pt-purge-fk-20261024')
def p95(v):
    s=sorted(v)
    return s[math.ceil(.95*len(s))-1]
def epoch(label):
    x=json.loads((p/(label+'.json')).read_text()); ts=x['traces']; ds=[t['deletion'] for t in ts]; ws=[w for t in ts for w in t['writes']]
    allrows=ds+ws
    r={'label':label,'samples':len(ds),'writes':len(ws),'deleteP95Ms':p95([d['completed']-d['began'] for d in ds]),'writeP95Ms':p95([w['completed']-w['began'] for w in ws]),'writeMaxMs':max(w['completed']-w['began'] for w in ws),'maxDispatchLatenessMs':max(w['began']-w['scheduled'] for w in allrows),'early':sum(w['began']<w['scheduled'] for w in allrows),'late':sum(w['began']-w['scheduled']>100 for w in allrows),'completionLate':sum(w['completed']-w['scheduled']>4000 for w in allrows),'oracleFailures':sum(not w['ok'] for w in allrows),'cleanup':len(x['cleanup'])}
    r['admitted']=r['samples']==20 and r['writes']==800 and r['writeP95Ms']<=50 and r['early']==0 and r['late']==0 and r['completionLate']==0 and r['oracleFailures']==0 and r['cleanup']==20
    return r
if sys.argv[1]=='aa':
    a,b=epoch('AA1'),epoch('AA2');ratio=max(a['deleteP95Ms'],b['deleteP95Ms'])/min(a['deleteP95Ms'],b['deleteP95Ms']);r={'epochs':[a,b],'p95Ratio':ratio,'admitted':a['admitted'] and b['admitted'] and ratio<=1.25};(p/'aa-admission.json').write_text(json.dumps(r,indent=2));print(json.dumps(r,indent=2));sys.exit(0 if r['admitted'] else 1)
else:
    aa=json.loads((p/'aa-admission.json').read_text());epochs=[epoch(x) for x in ['A1','B1','B2','A2']];pairs=[]
    for a,b in [(epochs[0],epochs[1]),(epochs[3],epochs[2])]:
        improvement=1-b['deleteP95Ms']/a['deleteP95Ms'];wg=b['writeP95Ms']<=max(20,a['writeP95Ms']*1.25);pairs.append({'baseline':a['label'],'candidate':b['label'],'improvement':improvement,'writeGuard':wg,'objective':improvement>=.50})
    baseline=json.loads((p/'plan-baseline.json').read_text());candidate=json.loads((p/'plan-candidate.json').read_text());idx=next(x for x in candidate['indexes'] if x['relname']=='sandboxes_parent_fk_idx');space={'candidateBytes':int(idx['bytes']),'totalGrowthFraction':(int(candidate['size'][0]['total_bytes'])-int(baseline['size'][0]['total_bytes']))/int(baseline['size'][0]['total_bytes'])};space['pass']=space['candidateBytes']<=2097152 and space['totalGrowthFraction']<=.02 and idx['indisvalid'] and idx['indisready'];r={'scope':'DB DELETE component only, not async S3 or public API latency','aa':aa,'epochs':epochs,'pairs':pairs,'space':space,'accepted':aa['admitted'] and all(x['admitted'] for x in epochs) and all(x['objective'] and x['writeGuard'] for x in pairs) and space['pass']};(p/'verdict.json').write_text(json.dumps(r,indent=2));print(json.dumps(r,indent=2));sys.exit(0 if r['accepted'] else 1)
