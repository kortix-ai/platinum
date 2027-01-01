import json, math, pathlib, sys
p=pathlib.Path('/tmp/pt-purge-fk-20261024-v3')
def percentile95(values):
    values=sorted(values)
    return values[math.ceil(.95*len(values))-1]
def epoch(label):
    raw=json.loads((p/(label+'.json')).read_text()); windows=raw['traces']; deletes=[w['deletion'] for w in windows]; writes=[r for w in windows for r in w['writes']]
    operations=deletes+writes
    scheduling=[]
    for window in windows:
        expected=list(range(40)); actual=sorted(r['i'] for r in window['writes'])
        checks=[actual==expected,window['readinessBarrier']>=window['readOnlyWarmup']['completed'],window['start']>window['readinessBarrier'],window['windowEnd']['observed']>=window['start']+5000,len(window['overlapWrites'])>0,abs(window['deletion']['scheduled']-window['start']-500)<1e-6]
        native=window['nativeClone'];telemetry=window['telemetry'];warmup=window['readOnlyWarmup']
        checks.extend([window['cloneStrategy']=='FILE_COPY',native['strategy']=='FILE_COPY','STRATEGY FILE_COPY' in native['sql'],native['completed']<=warmup['began'],len(telemetry)==4,telemetry[0]['completed']<=native['began'],telemetry[1]['began']>=native['completed'],telemetry[1]['completed']<=warmup['began'],telemetry[2]['completed']<=window['readinessBarrier'],telemetry[3]['began']>=window['windowEnd']['observed']])
        checks.extend(abs(r['scheduled']-window['start']-r['i']*50)<1e-6 and r['began']>=window['readinessBarrier'] for r in window['writes'])
        scheduling.append(all(checks))
    result={'label':label,'protocol':raw['protocol'],'samples':len(windows),'writes':len(writes),'deleteP95Ms':percentile95([r['completed']-r['began'] for r in deletes]),'writeP95Ms':percentile95([r['completed']-r['began'] for r in writes]),'oracleFailures':sum(not r['ok'] for r in operations),'early':sum(r['began']<r['scheduled'] for r in operations),'late':sum(r['began']-r['scheduled']>100 for r in operations),'completionLate':sum(r['completed']-r['scheduled']>4000 for r in operations),'fixedBarrierSchedulePass':all(scheduling),'cleanup':len(raw['cleanup']),'maxDispatchLagMs':max(r['began']-r['scheduled'] for r in operations)}
    result['admitted']=result['protocol']=='isolated-file-copy-local-windows-v3' and result['samples']==20 and result['writes']==800 and result['writeP95Ms']<=50 and result['oracleFailures']==0 and result['early']==0 and result['late']==0 and result['completionLate']==0 and result['fixedBarrierSchedulePass'] and result['cleanup']==20
    return result
mode=sys.argv[1]
if mode=='epoch':
    result=epoch(sys.argv[2]); filename='admission-'+sys.argv[2]+'.json'; accepted=result['admitted']
elif mode=='aa':
    a,b=epoch('AA1'),epoch('AA2');ratio=max(a['deleteP95Ms'],b['deleteP95Ms'])/min(a['deleteP95Ms'],b['deleteP95Ms']);result={'epochs':[a,b],'p95Ratio':ratio,'admitted':a['admitted'] and b['admitted'] and ratio<=1.25};filename='aa-admission.json';accepted=result['admitted']
elif mode=='abba':
    aa=json.loads((p/'aa-admission.json').read_text());epochs=[epoch(label) for label in ['A1','B1','B2','A2']];pairs=[]
    for a,b in [(epochs[0],epochs[1]),(epochs[3],epochs[2])]:
        improvement=1-b['deleteP95Ms']/a['deleteP95Ms'];pairs.append({'baseline':a['label'],'candidate':b['label'],'improvement':improvement,'objective':improvement>=.50,'writeGuard':b['writeP95Ms']<=max(20,a['writeP95Ms']*1.25)})
    baseline=json.loads((p/'plan-baseline.json').read_text());candidate=json.loads((p/'plan-candidate.json').read_text());idx=next(r for r in candidate['indexes'] if r['relname']=='sandboxes_parent_fk_idx');growth=(int(candidate['size'][0]['total_bytes'])-int(baseline['size'][0]['total_bytes']))/int(baseline['size'][0]['total_bytes']);space={'bytes':int(idx['bytes']),'growthFraction':growth,'pass':int(idx['bytes'])<=2097152 and growth<=.02 and idx['indisvalid'] and idx['indisready']};generic={'preparedGenericUsed':any(r['name']=='pfk_native' and int(r['generic_plans'])>0 for r in candidate['prepared']),'indexUsed':'sandboxes_parent_fk_idx' in json.dumps(candidate['generic'][-1])};result={'scope':'Isolated5s windows;20writes/s burst only first2s; DB DELETE component only, not continuous load, S3 completion or public API.','aa':aa,'epochs':epochs,'pairs':pairs,'space':space,'genericFK':generic,'accepted':aa['admitted'] and all(r['admitted'] for r in epochs) and all(r['objective'] and r['writeGuard'] for r in pairs) and space['pass'] and all(generic.values())};filename='verdict.json';accepted=result['accepted']
else:
    raise SystemExit('Unknown evaluation mode')
(p/filename).write_text(json.dumps(result,indent=2));print(json.dumps(result,indent=2));raise SystemExit(0 if accepted else 1)
