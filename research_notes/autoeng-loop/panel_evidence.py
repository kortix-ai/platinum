"""One evidence renderer for the overview and detailed Load Lab run page."""

import panel_shell

SCRIPT = r"""
const BenchEvidence=(()=>{
 const esc=x=>String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 const numeric=x=>typeof x==='number'&&Number.isFinite(x);
 const num=x=>numeric(x)?x.toLocaleString(undefined,{maximumFractionDigits:3}):'unavailable';
 const ms=x=>numeric(x)?num(x)+' ms':'unavailable';
 const name=x=>String(x).replace(/[_.]/g,' ');
 const table=(heads,rows)=>'<div class=scroll tabindex="0" role="region" aria-label="'+esc('Evidence table: '+heads.join(', '))+ '"><table role=table><thead role=rowgroup><tr role=row>'+heads.map(x=>'<th role=columnheader scope=col>'+esc(x)+'</th>').join('')+'</tr></thead><tbody role=rowgroup>'+rows.map(r=>'<tr role=row>'+r.map((x,i)=>'<td role=cell data-label="'+esc(heads[i]||'')+'">'+x+'</td>').join('')+'</tr>').join('')+'</tbody></table></div>';
 const tail=(d,p)=>ms(d?.['p'+p+'_ms'])+(d?.tail_qualification?.['p'+p]==='sparse'?' <small>(sparse)</small>':'');
 const distRow=(label,d)=>[esc(label),num(d?.n),ms(d?.p50_ms),tail(d,95),tail(d,99),ms(d?.max_ms)];
 const grades=v=>Object.entries(v?.grade_counts||{}).map(([g,n])=>esc(({'✓':'within budget','~':'timing warning','✗':'failed','?':'unproven'})[g]||g)+': '+num(n)).join(' · ')||'unavailable';
 const counterNames={verified_checkpoints:'Fully verified checkpoints',verified_logical_bytes:'Logical bytes compared',verified_file_reads:'Byte-exact reads',verified_path_comparisons:'Metadata/path comparisons',verified_absence_comparisons:'Expected-absence comparisons',verification_failures:'Failed verification checkpoints',metadata_mismatches:'Metadata mismatches',byte_mismatches:'Byte mismatches',missing_path_failures:'Missing paths',read_failures:'Read failures (not proof of data loss)',inventory_failures:'Inventory failures',fixture_bytes:'Logical fixture size (not verified coverage)',state_loss:'Data-loss signals'};
 const object=x=>x&&typeof x==='object'&&!Array.isArray(x)?x:{};
 const list=x=>Array.isArray(x)?x:[];
 const text=x=>typeof x==='string'?x:'unavailable';
 const count=x=>Number.isInteger(x)&&x>=0?num(x):'unavailable';
 function meterCount(value){
  // Keep missing values explicit without widening the aligned chart rail.
  if(!Number.isSafeInteger(value)||value<0)return 'n/a';
  return num(value);
 }
 const notes=x=>list(x).length?'<ul>'+list(x).map(v=>'<li>'+esc(typeof v==='string'?v:'Unrecognized limitation')+'</li>').join('')+'</ul>':'';
 function refs(entry){
  const groups=[['Flow references','flow_refs'],['Suite tiers','suite_tiers'],['Suite references','suite_refs'],['Suite references','suites'],['Evaluation suites','eval_suite_refs'],['Evaluation suites','eval_suites'],['Evaluation profiles','eval_profiles'],['Giga check IDs','check_ids'],['Giga check selectors','check_prefixes'],['Scenario references','scenario_ids']];
  return groups.filter(([,key])=>list(entry[key]).length).map(([label,key])=>'<p><strong>'+label+':</strong> '+list(entry[key]).map(v=>'<code>'+esc(text(v))+'</code>').join(', ')+'</p>').join('')||'<p>Executable references unavailable.</p>';
 }
 const disclosure=(key,title,body)=>'<details data-benchmark-key="'+esc(key)+'"><summary>'+title+'</summary><div class=benchmark-detail>'+body+'</div></details>';
 const familyGuide={
  execution:['Execution output and environment','Compares stdout, stderr, literal environment values and exit status; incomplete or truncated execution does not pass.'],
  ranges:['File bytes and range boundaries','Compares exact file bytes, partial-read boundaries, total size and end-of-file behavior across consumed input variations.'],
  mutations:['File changes and preservation','Checks bytes and inventory after append, truncate, overwrite, sparse extension, rename and delete/recreate operations.'],
  metadata:['Paths and permissions','Checks file inventory, path identity and permission modes after chmod, rename and recreation sequences.'],
  snapshots:['Lifecycle and branch isolation','Checks preserved disk bytes through stop/start, snapshot restore, fork and clone; parent and child mutations must stay isolated.']
 };
 const statusLabel=x=>typeof x==='string'&&x?name(x):'unavailable';
 const stamp=x=>{
  if(typeof x==='string'&&x)return esc(x);
  if(!numeric(x))return 'unavailable';
  const d=new Date(x*1000);
  return Number.isFinite(d.getTime())?esc(d.toISOString()):'unavailable';
 };
 const runLink=(id,options,label)=>{
  if(typeof id!=='string'||!id)return 'No recorded run';
  const q=new URLSearchParams();
  if(typeof options.sourceId==='string'&&options.sourceId)q.set('source',options.sourceId);
  q.set('run',id);
  return '<a href="/loadlab?'+esc(q.toString())+'#selected-run">'+esc(label||id)+'</a>';
 };
 const tone=x=>x==='PASS'?'pass':x==='FAIL'?'fail':'unknown';
 const outcome=x=>'<span class="benchmark-verdict benchmark-'+tone(x)+'">'+esc(typeof x==='string'&&x?x:'UNPROVEN')+'</span>';
 const loadVerdict=l=>numeric(l.failed_cases)&&l.failed_cases>0?'FAIL':l.verdict==='PASS'&&l.qualified!==true?'UNPROVEN':l.verdict;
 const scalar=x=>x===null||x===undefined?'unavailable':typeof x==='boolean'?(x?'yes':'no'):numeric(x)?num(x):typeof x==='string'?esc(x):'unavailable';
 function recordedFields(value,prefix=''){
  return Object.entries(object(value)).flatMap(([key,v])=>{
   const label=prefix?prefix+' · '+name(key):name(key);
   if(v&&typeof v==='object'&&!Array.isArray(v))return recordedFields(v,label);
   return [[esc(label),Array.isArray(v)?esc(JSON.stringify(v)):scalar(v)]];
  });
 }
 const metricWindow=m=>Array.isArray(m.window)&&m.window.length===2?stamp(m.window[0])+' → '+stamp(m.window[1]):'unavailable';
 function loadMetrics(load){
  const metrics=list(load.metrics).map(object);
  if(!metrics.length)return '<p class=benchmark-empty>Measurements unavailable for this load. No latency, throughput or correctness is inferred from its state.</p>';
  return table(['Measurement / meaning','Recorded value','Unit','Recorded window','Direction','Qualification'],metrics.map(m=>[
   '<strong>'+esc(typeof m.name==='string'?m.name:statusLabel(m.id))+'</strong><p>'+esc(typeof m.meaning==='string'?m.meaning:'Measurement meaning unavailable.')+'</p>',
   num(m.value),esc(typeof m.unit==='string'?m.unit:'unavailable'),metricWindow(m),
   esc(m.direction==='lower'?'Lower is better':m.direction==='context'?'Context only':'unavailable'),
   esc(typeof m.qualification==='string'?m.qualification:'Qualification unavailable')
  ]))+'<p>Diagnostic per-run measurements are not the eligible benchmark score. HTTP 2xx is not oracle-verified goodput; rates and byte counts with different windows are never pooled. Backend identity, clock and cleanup gates still apply.</p>';
 }
 function benchmarkLoads(b){
  if(Array.isArray(b.loads))return b.loads.map(object);
  return list(object(b.decision).required_load_ids).filter(id=>typeof id==='string').map(id=>({id,name:name(id),state:'unavailable',reason:'Load definition only; recorded load evidence unavailable.'}));
 }
 function loadTable(b,options){
  const loads=benchmarkLoads(b);
  if(!loads.length)return '<p class=benchmark-empty>Required load conditions unavailable. Missing evidence is not a completed run or a pass.</p>';
  return table(['Required load','Attempt','Observed','Local pass','Failed','Unproven','Gate','Receipts'],loads.map((l,index)=>{
   const id=typeof l.id==='string'?l.id:String(index);
   const sourceRows=recordedFields({source:l.source,cleanup:l.cleanup});
   const detail='<p>'+esc(l.description||'Load description unavailable.')+'</p><p>'+esc(l.reason||'Qualification reason unavailable.')+'</p><p>Saved run verdict: '+esc(l.verdict||'unavailable')+' · '+(l.qualified===true?'backend-qualified':'not backend-qualified')+'</p><h3>Execution and cleanup blockers</h3>'+caseBlockers(l.case_blockers)+loadMetrics(l)+disclosure('load-source-'+id,'Source, identity and cleanup',table(['Recorded field','Value'],sourceRows));
   return ['<strong>'+esc(l.name||statusLabel(l.id))+'</strong>',esc(statusLabel(l.state))+(l.provisional===true?' · provisional':''),
    ...['executed_cases','passed_cases','failed_cases','unproven_cases'].map(key=>count(l[key])),
    '<span title="'+esc(l.reason||'Qualification unavailable.')+'">'+outcome(loadVerdict(l))+'</span>',
    runLink(l.run_id,options,'Run')+disclosure('load-'+id,'Details',detail)];
  }));
 }
function caseBlockers(value){
 const b=object(value),available=['available','partial'].includes(b.availability);
 const observed=(key,prior=false)=>{
  const availability=prior?b.prior_oracle_availability:b.availability;
  return available&&['available','partial'].includes(availability)?(availability==='partial'&&Number.isInteger(b[key])?'≥ ':'')+count(b[key]):'unavailable';
 };
 return '<div class="benchmark-card-table benchmark-blocker-table">'+table(['Recorded blocker','Unique cases','Meaning'],[
   ['Error observations',observed('error_cases'),'Cases with a recorded error, not necessarily a failed content comparison.'],
   ['Skipped observations',observed('skipped_cases'),'A skipped case receives no correctness credit.'],
   ['Unexecuted',observed('unexecuted_cases'),'No executed record in the authoritative scope; unavailable while its execution ledger is incomplete.'],
   ['Cleanup blocked',observed('cleanup_blocked_cases'),'Explicit owned-resource cleanup failure or quarantine; not inferred from an unrelated family.'],
   ['Oracle passed, cleanup blocked',observed('oracle_passed_cleanup_blocked_cases',true),'Only an explicitly recorded pre-cleanup oracle pass. Historical missing outcomes remain unavailable.']
  ])+'</div><p class=benchmark-note>These sets overlap; do not sum them into unproven cases. A prior oracle pass is not a qualified case pass. Partial counts are observed lower bounds, not complete totals.</p>'+
  '<p class=benchmark-note>Ledger availability: '+esc(b.availability||'unavailable')+' · prior oracle outcomes: '+esc(b.prior_oracle_availability||'unavailable')+'.</p>';
}
function caseBlockerDetails(b,withFamilies=false){
 let body=caseBlockers(b.case_blockers);
 if(withFamilies&&list(b.case_families).length){
  body+='<h3>Blockers by oracle family</h3><div class=benchmark-card-table>'+table(['Family','Errors','Skipped','Unexecuted','Cleanup blocked','Availability'],list(b.case_families).map(object).map(f=>{
   const x=object(f.case_blockers),available=['available','partial'].includes(x.availability);
   return [esc(typeof f.name==='string'?f.name:statusLabel(f.id)),...['error_cases','skipped_cases','unexecuted_cases','cleanup_blocked_cases'].map(k=>available?(x.availability==='partial'&&Number.isInteger(x[k])?'≥ ':'')+count(x[k]):'unavailable'),esc(x.availability||'unavailable')];
  }))+'</div>';
 }
 return disclosure('case-blockers','Execution and cleanup blockers',body);
}
function otherRequestScopes(e){
 const scopes=e.request_scopes;
 if(!scopes||typeof scopes!=='object'||Array.isArray(scopes))
  return '<p>Case and victim request observations are unavailable for this producer. Zero load-generator refusals do not establish zero refusals in tests.</p>';
 const recorded=['case','victim'].filter(id=>Object.hasOwn(scopes,id));
 if(!recorded.length)return '<p>No case or victim request source was recorded by this instrument. This is not a zero for all platform traffic.</p>';
 return table(['Traffic scope','Logical completions','Attempt observations','HTTP429 attempts','HTTP503 attempts','Retry decisions','Wait overlap','Observer coverage'],recorded.map(id=>{
  const r=object(scopes[id]),a=object(r.attempts),o=object(a.outcomes),retries=object(r.retries),waits=object(retries.waits),coverage=object(a.coverage);
  const observed=x=>['observed','no_observations','partial'].includes(a.availability)?(a.availability==='partial'&&Number.isInteger(x)?'≥ ':'')+count(x):'unavailable';
  return [id==='case'?'Native case requests':'Continuous victim requests',['observed','no_observations'].includes(r.availability)?count(r.n):'unavailable',observed(a.n),observed(o['429']),observed(o['503']),
   ['observed','no_observations','partial'].includes(retries.availability)?(retries.availability==='partial'&&Number.isInteger(retries.decisions_n)?'≥ ':'')+count(retries.decisions_n):'unavailable',
   ['observed','no_observations','partial'].includes(waits.availability)?(waits.availability==='partial'&&numeric(waits.overlap_actual_ms)?'≥ ':'')+ms(waits.overlap_actual_ms):'unavailable',
   esc(coverage.availability||a.availability||'unavailable')+'<p>'+count(coverage.contexts_with_observer_n)+' supported / '+count(coverage.contexts_without_observer_n)+' unsupported contexts</p>'];
 }))+'<p>Logical completions, transport invocations and retry decisions are different cohorts, not a retry-rate fraction or failed-case count. Partial observations are lower bounds. Raw file/stream transfers, standalone checks and episodic workflow requests are not covered by these taps.</p>'+
 recorded.map(id=>{const r=object(scopes[id]),w=object(r.window);return '<p><strong>'+esc(id)+'</strong> · '+stamp(w.start)+' → '+stamp(w.end)+' · '+esc(typeof r.scope==='string'?r.scope:'Scope unavailable.')+'</p>';}).join('');
}
 function failures(b,options){
  const rows=list(b.failures).map(object),c=object(b.coverage),families=new Map(list(b.case_families).map(object).map(f=>[f.id,f]));
  if(!rows.length)return '<p class=benchmark-empty>'+(c.available!==true?'Failure diagnostics unavailable; the benchmark is not proven.':numeric(c.failed_cases)&&c.failed_cases>0?'Failed cases are recorded, but detailed diagnostics are unavailable for this instrument.':'No individual failure diagnostics recorded. Unproven cases still block the score.')+'</p>';
  const representatives=new Map();
  rows.forEach(f=>{const key=f.family||f.name||f.case_id;if(!representatives.has(key))representatives.set(key,f);});
  const leading=[...representatives.values()].sort((a,b)=>(families.get(b.family)?.failed||0)-(families.get(a.family)?.failed||0)).slice(0,3);
  const remaining=rows.filter(f=>!leading.includes(f));
  const renderRows=entries=>'<ul class=benchmark-failures>'+entries.map((f,index)=>{
   const guide=familyGuide[f.family],family=families.get(f.family),label=typeof family?.name==='string'?family.name:typeof f.name==='string'?f.name:guide?guide[0]:'Recorded failure';
   const detail=typeof f.detail==='string'?f.detail:'Failure detail unavailable.';
   let summary=detail;
   if(detail.startsWith('{')){
    summary='Oracle comparison failed; recorded expected and observed values are in the receipt.';
    try{
     const d=JSON.parse(detail.split('; cleanup',1)[0]),observed=object(d.observed),expected=object(d.expected);
     if(Number.isInteger(observed.http)&&Number.isInteger(expected.http)&&observed.http!==expected.http)
      summary='Required '+(typeof d.operation==='string'?statusLabel(d.operation):'request')+' returned HTTP '+observed.http+'; expected '+expected.http+(observed.code==='rate_limited'?' · rate limited':'');
    }catch{}
   }
   return '<li><div><strong>'+esc(label)+(numeric(family?.failed)?' · '+count(family.failed)+' failed cases':'')+'</strong><p>'+esc(summary)+'</p></div>'+
    disclosure('failure-'+(typeof f.case_id==='string'?f.case_id:index)+'-'+text(f.load_id),'Failure receipt',
     '<p>Case: <code>'+esc(text(f.case_id))+'</code></p><p>Oracle family: '+esc(text(f.family))+' · load: '+esc(text(f.load_id))+'</p><pre class=benchmark-diagnostic>'+esc(detail)+'</pre><p>'+runLink(f.run_id,options)+'</p>')+'</li>';
  }).join('')+'</ul>';
  return renderRows(leading)+(remaining.length?disclosure('more-failures',count(remaining.length)+' more recorded diagnostics',renderRows(remaining)):'')+
   '<p class=benchmark-note>Leading failure groups first; '+count(rows.length)+' recorded diagnostics remain accessible. A recorded check failure does not by itself establish a platform bug.</p>';
 }
 function oracleFamilies(b){
  const c=object(b.coverage),cases=object(b.case_set);
  const families=Array.isArray(b.case_families)?b.case_families.map(object):Object.entries(object(cases.families)).map(([id,defined])=>({id,defined}));
  if(!families.length)return '<p class=benchmark-empty>Oracle family definitions and observations unavailable.</p>';
  return table(['Oracle / what it checks','Defined variations','Executed','Passed · all 8 loads','Failed','Unproven'],families.map(f=>{
   const guide=familyGuide[f.id];
   return ['<strong>'+esc(typeof f.name==='string'?f.name:guide?guide[0]:statusLabel(f.id))+'</strong><p>'+esc(typeof f.description==='string'?f.description:guide?guide[1]:'Oracle description unavailable.')+'</p>',
    count(f.defined),...['executed','passed','failed','unproven'].map(k=>count(f[k]))];
  }))+'<p class=benchmark-note>Defined variations change inputs to these oracles; they are not independently authored test implementations. Executed means observed in at least one required load. A case passes only after all eight required loads pass; any failure makes it failed, and the rest remain unproven.</p>';
 }
 function featureCatalog(b){
  if(!Array.isArray(b.features))return disclosure('features','Feature catalog · unavailable','<p>Feature catalog data unavailable. Native case coverage is not full feature certification.</p>');
  const available=object(b.coverage).available===true,features=b.features.map(object);
  return disclosure('features','Feature catalog · '+count(features.length)+' reference entries',
   '<p>These entries map the product to executable references. The baseline is shared once, not multiplied by each feature. Catalog references alone are not passing receipts.</p>'+
   features.map((f,index)=>{
    const fc=object(f.coverage),defined=f.case_definition_count??fc.defined;
    return disclosure('feature-'+(typeof f.id==='string'?f.id:index),esc(typeof f.name==='string'?f.name:text(f.id))+' <span class=benchmark-summary-note>· '+count(defined)+' native definitions</span>',
     '<p>'+esc(typeof f.description==='string'?f.description:'Feature description unavailable.')+'</p>'+
     table(['Defined','Executed','Passed · all 8 loads','Failed','Unproven'],[[count(defined),...['executed','passed','failed','unproven'].map(k=>available?count(fc[k]):'unavailable')]])+
     '<p>'+(defined===0?'No coverage from this native case bank. Feature correctness remains unproven.':'Native-bank scope only. Other journeys, suites and surfaces need their own actual receipts.')+'</p>'+refs(f)+notes(f.limitations));
   }).join(''));
 }
function completeCoverage(b){
 const c=object(b.coverage);
 return c.available===true&&c.required_loads===8&&Number.isSafeInteger(c.defined_cases)&&c.defined_cases>0&&c.executed_cases===c.defined_cases&&c.passed_cases===c.defined_cases&&c.failed_cases===0&&c.unproven_cases===0;
}
function eligibleObjective(b){
 const o=object(b.optimization);
 return completeCoverage(b)&&o.eligible===true&&o.verdict==='PASS'&&numeric(o.metric)&&o.metric>0;
}
 function objective(b){
  const o=object(b.optimization),eligible=eligibleObjective(b);
  const reason=o.eligible===true&&!completeCoverage(b)?'The latest cohort does not establish 100% correctness across all required loads.':typeof o.reason==='string'&&o.reason?o.reason:'No eligible PASS decision with a finite positive metric is recorded.';
  return '<section class=benchmark-objective aria-label="Gated benchmark score"><h3>Optimization</h3>'+
   table(['Objective','Score','Unit / direction','Correctness gate'],[['Worst-load W1 p95',eligible?esc(String(o.metric)):'<strong>null · blocked</strong>','candidate / reference × · lower','100% across 8 loads · both pinned arms']])+
   '<p>'+esc(reason)+'</p>'+disclosure('score-contract','Score contract','<p>Each pinned run’s scored window is used, then the worst of eight load ratios. Source, identity, window and cleanup must qualify. Failed, skipped, errored or missing evidence blocks optimization. An eligible descriptive comparison is not a statistically certified WIN.</p>')+'</section>';
 }
 function provenance(b,options){
  const c=object(b.coverage),o=object(b.optimization),baseline=object(b.baseline),cases=object(b.case_set),space=object(b.load_space),decision=object(b.decision);
  const historical=c.definitions_scope==='historical',membership=object(c.membership);
  const observed=key=>c.available===true?count(c[key]):'unavailable';
  return disclosure('baseline-refs','Evidence & method',
   '<h3>Definitions are not completed work</h3>'+
   table(['Definition / observation','Recorded count'],[...(options.view==='loads'?[]:[['Load configuration definitions',count(space.planned_payloads)]]),['Current native definitions',count(c.current_defined_cases??cases.required_cases)],...(historical?[['Historical selected cases',count(c.defined_cases)],['Recovered historical IDs',count(membership.recovered_case_ids)]]:[]),['Required loads',count(c.required_loads??(list(decision.required_load_ids).length||null))],['Required case/load observations',count(c.required_observations)],['Executed case/load observations',observed('executed_observations')],['Passed case/load observations',observed('passed_observations')]])+
   '<p>Cases are unique across the cohort; case/load observations count the same case separately in each load. Local passes do not become all-load case passes.</p>'+
   (options.view==='overview'?'<p>'+(historical?'One atlas square represents one recovered historical ID; unrecovered IDs are not synthesized. Historical definitions and family attribution remain unavailable.':'One atlas square represents one native definition in inventory order; failures take precedence.')+' Observation coverage is not passing coverage. Empty gauges are measured zero; dashed gauges are unavailable. Full blocks and one-decimal percentages are truncated hints; exact counts are authoritative. Failure excerpts are examples, not the complete ledger.</p>':'')+
   '<h3>Recorded identities</h3><p>Baseline: '+esc(typeof baseline.name==='string'?baseline.name:'unavailable')+'</p><p>'+esc(typeof baseline.description==='string'?baseline.description:'Baseline description unavailable.')+'</p>'+
   (typeof options.sourceLabel==='string'?'<p>Evidence source: '+esc(options.sourceLabel)+'</p>':'')+
   '<p>Current catalog SHA256: <code>'+esc(text(b.catalog_sha256))+'</code></p><p>Current case bank: <code>'+esc(text(cases.id))+'</code> · <code>'+esc(text(cases.case_set_sha256))+'</code></p>'+
   (historical?'<p>Historical case bank: <code>'+esc(text(membership.case_set_id))+'</code> · <code>'+esc(text(membership.case_set_sha256))+'</code></p>':'')+
   '<p>Cohort: <code>'+esc(text(c.cohort_id))+'</code> · decision: <code>'+esc(text(o.decision_id))+'</code> · backend verdict: '+esc(text(o.verdict))+'</p>'+
   '<p>Evidence file updated: '+stamp(c.updated_at)+' (file update, not system-under-test capture time).</p>'+
   '<p>'+esc(typeof c.scope==='string'?c.scope:'Coverage scope unavailable.')+' '+esc(typeof o.scope==='string'?o.scope:'Optimization scope unavailable.')+'</p>'+
   '<p>Exact recorded runs: '+(list(c.run_ids).length?list(c.run_ids).map(id=>runLink(id,options)).join(', '):'unavailable')+'</p>'+
   '<p>Historical receipts and Production smoke do not certify this bank. Native evidence does not certify every feature or prove post-load recovery.</p>'+refs(baseline)+notes(baseline.limitations)+notes(b.limitations));
 }
 const nativeStatus=(row,b)=>row.status==='FAIL'?'FAIL':row.status==='PASS'&&object(b.case_inventory).availability==='available'&&object(b.coverage).available===true?'PASS':'UNPROVEN';
 function viewLink(options,view,extra={}){
  const query=new URLSearchParams();
  if(typeof options.sourceId==='string')query.set('source',options.sourceId);
  Object.entries(extra).forEach(([key,value])=>query.set(key,value));
  return '/'+(query.size?'?'+query.toString():'')+'#'+view;
 }
 const pane=(title,body,kind='')=>'<section class="director-pane '+kind+'"><h2>'+esc(title)+'</h2>'+body+'</section>';
 function meter(value,total,tone='observed',label='Observation coverage'){
  const measured=Number.isSafeInteger(value)&&value>=0&&Number.isSafeInteger(total)&&total>=0&&value<=total;
  const segments=Number.isSafeInteger(total)&&total>0?Math.min(28,total):28;
  const ratio=measured&&total>0?value/total:null,filled=ratio===null?0:Math.floor(ratio*segments);
  const scale=ratio===null?(measured?'empty':'unmeasured'):num(Math.floor(ratio*1000)/10)+'%';
  const description=label+': '+(measured?count(value)+' of '+count(total)+(total>0?' ('+scale+')':'; no defined denominator'):'unmeasured; a missing or invalid count is not zero')+'. Each full block represents '+(measured&&total>0?num(total/segments):'an unavailable number of')+' scale units; partial blocks are not filled.';
  return '<span class=director-meter-wrap role=img aria-label="'+esc(description)+'"><span class="director-meter '+tone+(measured?'':' unmeasured')+'" style="--meter-segments:'+segments+'" aria-hidden=true>'+Array.from({length:segments},(_,index)=>'<i'+(index<filled?' class=filled':'')+'></i>').join('')+'</span><span class=director-meter-scale aria-hidden=true><span>0</span><span>'+scale+'</span><span>'+count(total)+'</span></span></span>';
 }
 function failureSummary(detail){
  const raw=typeof detail==='string'?detail:'unavailable',end=raw.lastIndexOf('}');
  try{
   const receipt=JSON.parse(raw.slice(0,end+1)),observed=object(receipt.observed);
   const parts=[typeof receipt.operation==='string'?receipt.operation:null,Number.isSafeInteger(observed.http)?'HTTP '+observed.http:null,typeof observed.code==='string'?observed.code:null].filter(Boolean);
   return parts.length?parts.join(' · ')+raw.slice(end+1):raw;
  }catch{return raw;}
 }
 function directorOverview(b,options){
  const c=object(b.coverage),available=c.available===true,loads=benchmarkLoads(b),required=c.required_loads;
  const cases=available?c.defined_cases:null,known=key=>available?c[key]:null,blockers=object(b.case_blockers),optimization=object(b.optimization);
  const historical=c.definitions_scope==='historical',membership=object(c.membership);
  const recordedLoads=Array.isArray(b.loads)&&loads.length>0;
  const done=recordedLoads&&loads.every(load=>typeof load.state==='string'&&load.state!=='unavailable')?loads.filter(load=>load.state==='done').length:null;
  const loadPasses=recordedLoads&&loads.every(load=>typeof load.qualified==='boolean')?loads.filter(load=>loadVerdict(load)==='PASS'&&load.qualified===true).length:null;
  const gauges=[['Observed cases',known('executed_cases'),cases,'observed','Observed native variants; execution is not qualification'],['Qualified cases',known('passed_cases'),cases,'mint','Native variants qualified across all required loads'],['Known failures',known('failed_cases'),cases,'coral','Native variants with recorded failures'],['Unproven cases',known('unproven_cases'),cases,'amber','Native variants not qualified across all required loads'],['Completed loads',done,required,'observed','Completed load runs; completion is not qualification'],['Qualified loads',loadPasses,required,'mint','Load runs with a qualified PASS']];
  const gaugeRows=gauges.map(([label,value,total,tone,description])=>'<div class=director-gauge><span>'+esc(label)+'</span>'+meter(value,total,tone,description)+'<b title="'+esc(count(value)+' / '+count(total))+'">'+meterCount(value)+'<span class=dim>/'+meterCount(total)+'</span></b></div>').join('');
  const cohortRows=[['Recorded cohort','<code class=director-clip title="'+esc(text(c.cohort_id))+'">'+esc(text(c.cohort_id))+'</code>'],['Case/load observations',count(known('executed_observations'))+' / '+count(c.required_observations)],historical?['Recovered case IDs',count(membership.recovered_case_ids)+' / '+count(c.defined_cases)]:['Unexecuted variants',count(blockers.unexecuted_cases)],['Record completeness',historical?esc(membership.availability||'unavailable'):esc(blockers.availability||'unavailable')],['File updated',stamp(c.updated_at)],['Source',esc(options.sourceLabel||'Selected evidence source')]];
  const eligible=eligibleObjective(b),scoreRows=[['Comparison',eligible?'<strong class=director-mint>'+num(optimization.metric)+'×</strong>':'<strong class=director-amber>BLOCKED</strong>'],['Objective','worst-load W1 p95'],['Direction','lower · candidate/reference'],['Correctness gate','100% · both pinned arms'],['Decision',esc(optimization.decision_id||'not recorded')],['Statistical claim','not a certified WIN']];
  const loadRows=loads.map(load=>['<a href="'+esc('/loadlab'+(typeof options.sourceId==='string'?'?source='+encodeURIComponent(options.sourceId):'')+(load.run_id?(typeof options.sourceId==='string'?'&':'?')+'run='+encodeURIComponent(load.run_id):'')+'#selected-run')+'">'+esc(load.name||load.id)+'</a>',esc(statusLabel(load.state)),count(load.passed_cases),count(load.failed_cases),count(load.unproven_cases),outcome(loadVerdict(load))]);
  const savedFailures=list(b.failures).map(object),failureRows=savedFailures.map(failure=>[
   failure.case_id?'<a href="'+esc(viewLink(options,'tests',{test_query:failure.case_id}))+'">'+esc(failure.family||'case')+'</a>':esc(failure.name||'progress'),
   '<span class=director-clip title="'+esc(text(failure.load_id))+'">'+esc(text(failure.load_id))+'</span>',
   '<span class=director-diagnostic title="'+esc(text(failure.detail))+'">'+esc(failureSummary(failure.detail))+'</span>'
  ]);
  const inventory=object(b.case_inventory),caseRows=list(inventory.rows).map(object);
  const atlas=caseRows.length?'<div class=director-atlas role=group aria-label="'+esc((historical?'Saved case IDs: ':'Native case atlas: ')+count(caseRows.length)+(historical?' recovered IDs; missing historical IDs are not invented.':' linked definitions in inventory order.')+' One square per case; observed execution is not qualification. Recorded failures take precedence.')+'" aria-description="One Tab stop. Use arrow keys to move between cases, Home or End for the first or last case, and Enter to open its evidence.">'+caseRows.map((row,index)=>{
   const status=nativeStatus(row,b),tone=status==='PASS'?'mint':status==='FAIL'?'coral':row.execution==='observed'?'observed':'unknown';
   const description=row.id+' · '+(status==='PASS'?'qualified across required loads':status==='FAIL'?'failed':'unproven')+' · execution '+(typeof row.execution==='string'?row.execution:'unmeasured');
   return '<a class="'+tone+'" data-atlas-index="'+index+'" tabindex="'+(index===0?'0':'-1')+'" href="'+esc(viewLink(options,'tests',{test_query:row.id}))+'" title="'+esc(description)+'" aria-label="'+esc(description)+'"></a>';
  }).join('')+'</div>':'<p class=benchmark-empty>Individual case evidence unavailable.</p>';
  const familyRows=list(b.case_families).map(object).map(family=>'<div class=director-family><span>'+esc(family.name||family.id)+'</span>'+meter(family.executed,family.defined,'observed',(family.name||family.id||'Oracle family')+' observed cases; observation is not qualification')+'<b title="'+esc(count(family.executed)+' / '+count(family.defined))+'">'+meterCount(family.executed)+'<span class=dim>/'+meterCount(family.defined)+'</span></b></div>').join('');
  const journeys=object(b.journey_inventory),journeyRows=list(journeys.rows).map(object);
  const journeyPreview=journeyRows.length?table(['Registered journey','Live proof'],journeyRows.slice(0,4).map(row=>['<a href="'+esc(viewLink(options,'e2e'))+'" title="'+esc(row.journey)+'">'+esc(row.id)+'</a>','<span class=director-amber>unproven</span>'])):'<p class=benchmark-empty>Canonical journey export unavailable.</p>';
  return '<div class=director-overview><div class=director-top>'+
   pane('Correctness gates',gaugeRows)+
   pane('Recorded cohort',table(['Field','Recorded value'],cohortRows),'director-key-values')+
   pane('Optimization',table(['Gate','State'],scoreRows)+'<p class=director-caption title="'+esc(optimization.reason||'')+'">'+esc((optimization.reason||'No eligible comparison.').slice(0,160))+'</p>','director-key-values')+
   '</div><div class=director-middle>'+
   pane('Required loads · '+count(loads.length),table(['Load condition','State','Local pass','Failed','Unproven','Gate'],loadRows)+'<p class=director-caption><a href="/loadlab'+(typeof options.sourceId==='string'?'?source='+esc(encodeURIComponent(options.sourceId)):'')+'">All runs →</a></p>','director-loads')+
   pane('Failure excerpts · '+count(savedFailures.length),failureRows.length?table(['Case family','Load','Recorded reason'],failureRows)+'<p class=director-caption><a href="'+esc(viewLink(options,'tests'))+'">All case evidence →</a></p>':'<p class=benchmark-empty>No individual diagnostics recorded.</p>','director-failures')+
   '</div><div class=director-bottom>'+
   pane((historical?'Saved case IDs · ':'Native case atlas · ')+count(caseRows.length),atlas+'<div class=director-atlas-legend><span class=director-mint>qualified</span><span class=director-coral>failed</span><span class=director-observed>observed / unproven</span><span>unexecuted / unknown</span></div>','director-atlas-pane')+
   pane(historical?'Current family coverage':'Oracle observation coverage',familyRows)+
   pane('End-to-end registry · '+(journeys.availability==='available'?count(journeyRows.length):'unavailable'),journeyPreview+'<p class=director-caption><a href="'+esc(viewLink(options,'e2e'))+'">All journeys →</a></p>')+
   '</div></div>';
 }
const freshControls=()=>({inventory:'all',query:'',family:'all',status:'all',surface:'all',tier:'all',load:'all',trace_load:'',e2e_scope:'product',page:1});
 const codes=values=>list(values).map(value=>'<code>'+esc(value)+'</code>').join(' · ')||'unavailable';
 const matching=(row,query)=>!query||row.toLowerCase().includes(query.toLowerCase().trim());
 const selectControl=(key,label,values,value)=>'<label class=benchmark-filter><span class=benchmark-sr-label>'+esc(label)+'</span><select data-benchmark-control="'+key+'" aria-label="'+esc(label)+'" title="'+esc(label)+'">'+values.map(([id,title])=>'<option value="'+esc(id)+'"'+(value===id?' selected':'')+'>'+esc(title)+'</option>').join('')+'</select></label>';
 const searchControl=state=>'<label class="benchmark-filter benchmark-search"><span class=benchmark-sr-label>Search this inventory</span><input type=search maxlength=256 data-benchmark-control=query aria-label="Search this inventory" placeholder="Search name, ID, behavior or input…" value="'+esc(state.query)+'"></label>';
 function inventoryToolbar(state,filters=''){
  return '<div class=benchmark-toolbar>'+searchControl(state)+filters+'<button type=button class=benchmark-button data-benchmark-action=reset aria-label="Clear filters">Reset</button></div>';
 }
 function inventoryPage(rows,state,label){
  const size=25,pages=Math.max(1,Math.ceil(rows.length/size)),page=Math.min(Math.max(1,state.page),pages),start=(page-1)*size;
  const range=rows.length?num(start+1)+'–'+num(Math.min(start+size,rows.length)):'0';
  return {rows:rows.slice(start,start+size),footer:'<div class=benchmark-pager><p role=status aria-live=polite>Showing '+range+' of '+num(rows.length)+' '+esc(label)+'</p><div><button type=button class=benchmark-button data-benchmark-action=page data-value="'+(page-1)+'"'+(page===1?' disabled':'')+'>Previous</button><span>Page '+page+' / '+pages+'</span><button type=button class=benchmark-button data-benchmark-action=page data-value="'+(page+1)+'"'+(page===pages?' disabled':'')+'>Next</button></div></div>'};
 }
 function noMatches(){return '<p class=benchmark-empty>No matches in this inventory. Clear the filters to see all definitions.</p>';}
 function inventoryOverview(b,options,state){
  const rows=list(object(b.case_inventory).rows).map(object),families=list(b.case_families).map(object),checks=list(options.checks).map(object),c=object(b.coverage);
  const historical=c.definitions_scope==='historical';
  const groups=[
   ['files','Files','Exact bytes, partial reads, edits, names and permissions.',['ranges','mutations','metadata','transactions'],['files']],
   ['execution','Commands & agent jobs','Correct output, exit codes, environments and job artifacts.',['execution','pipeline'],['exec','env','workers','flow','journey']],
   ['snapshots','Snapshots & clones','Restore saved files and keep parent/child changes isolated.',['snapshots','history'],['snapshot']],
   ['lifecycle','Start, stop & archive','Preserve state through restarts, idle wake and archival.',[],['lifecycle','startkind','archive','integrity']],
   ['network','Networking & previews','HTTP, WebSockets, ports, DNS and preview routing.',[],['network']],
   ['security','Auth & isolation','Reject unauthorized access and protect each tenant’s data.',[],['auth','oauth','isolation','secrets']],
   ['templates','Templates','Template builds, versions and sandbox boots.',[],['template']],
   ['volumes','Volumes','Volume creation, attachments and persistent files.',[],['volume']],
   ['accounts','Accounts & integrations','Account, billing and webhook contracts.',[],['account','billing','webhooks']],
   ['api','APIs & SDKs','Client compatibility, API errors and control-plane contracts.',[],['compat','surface','errors','meta']],
   ['load','Load & recovery','Concurrent work stays correct and recovers after pressure.',[],['load','continuity','concurrency']]
  ];
  const knownFamilies=new Set(groups.flatMap(group=>group[3])),knownAreas=new Set(groups.flatMap(group=>group[4]));
  for(const f of families)if(!knownFamilies.has(f.id))groups.push(['family-'+f.id,text(f.name),text(f.description),[f.id],[]]);
  for(const area of new Set(checks.map(row=>row.category).filter(value=>typeof value==='string')))
   if(!knownAreas.has(area))groups.push(['area-'+area,name(area), 'Additional platform checks.',[],[area]]);
  const valid=x=>Number.isSafeInteger(x)&&x>=0;
  const measured=items=>c.available===true&&items.length>0&&items.every(f=>['defined','passed','failed','unproven'].every(key=>valid(f[key]))&&f.passed+f.failed+f.unproven===f.defined);
  const sum=(items,key)=>items.reduce((n,item)=>n+item[key],0);
  const familyLabels={ranges:'Partial-file reads',mutations:'Edits & renames',metadata:'Names & permissions',execution:'Command output & exit codes',snapshots:'Restore, restart & clone',transactions:'Atomic file publication',pipeline:'Multi-step jobs',history:'Historical file versions'};
  const areaLabels={compat:'SDK compatibility',env:'Environment',exec:'Execution',flow:'Workflows',integrity:'Durability',isolation:'Tenant isolation',meta:'Control plane',oauth:'OAuth',startkind:'Start / resume',surface:'API surfaces',volume:'Volumes'};
  const browse=(kind,id,label,n)=>'<button type=button class=benchmark-test-link data-benchmark-action=family data-inventory="'+kind+'" data-value="'+esc(id)+'"><span>'+esc(label)+'</span><span>'+count(n)+'</span></button>';
  const features=groups.map(([id,title,goal,nativeIds,areas])=>{
   const fs=families.filter(f=>nativeIds.includes(f.id)),cs=checks.filter(row=>areas.includes(row.category));
   if(!fs.length&&!cs.length)return '';
   const matches=matching(title+' '+goal,state.query)||fs.some(f=>matching(f.name+' '+f.description,state.query))||
    rows.some(row=>nativeIds.includes(row.family_id)&&matching([row.id,row.inputs,row.oracle].join(' '),state.query))||
    cs.some(row=>matching([row.id,row.what,row.category].join(' '),state.query));
   if(!matches)return '';
   const defined=fs.every(f=>valid(f.defined))?sum(fs,'defined'):null;
   const counts=[fs.length?count(defined)+(historical?' current definitions':' load cases'):'',cs.length?count(cs.length)+' feature checks':''].filter(Boolean).join(' · ');
   let result='<span class=dim>No run results</span>';
   if(fs.length){
    if(measured(fs)){
     const passed=sum(fs,'passed'),failed=sum(fs,'failed'),unproven=sum(fs,'unproven');
     const detail=failed?count(passed)+' passed · '+count(unproven)+' not proven':unproven?count(unproven)+' not proven':'Every required load';
     result='<span><strong class="'+(failed?'director-coral':passed===defined?'director-mint':'director-amber')+'">'+(failed?count(failed)+' failed':count(passed)+' / '+count(defined)+' passed')+'</strong><small>'+detail+'</small></span>';
    }else result='<span class=dim>Results unavailable</span>';
   }
   const loadLinks=fs.map(f=>historical?'<div class=benchmark-note>'+esc(familyLabels[f.id]||text(f.name))+' · '+count(f.defined)+'</div>':browse('native',text(f.id),familyLabels[f.id]||text(f.name),f.defined)).join('');
   const checkLinks=areas.map(area=>{const n=cs.filter(row=>row.category===area).length;return n?browse('checks',area,areaLabels[area]||name(area).replace(/^./,ch=>ch.toUpperCase()),n):'';}).join('');
   return '<details class=benchmark-feature data-benchmark-key="feature-'+esc(id)+'" data-feature="'+esc(id)+'"><summary><span class=benchmark-feature-name><strong>'+esc(title)+'</strong><small>'+esc(counts)+'</small></span><span class=benchmark-feature-goal>'+esc(goal)+'</span><span class=benchmark-feature-result>'+result+'</span></summary>'+
    '<div class=benchmark-feature-tests>'+(loadLinks?'<section><h3>'+(historical?'Current definitions · historical attribution unavailable':'Under-load cases')+'</h3>'+loadLinks+'</section>':'')+(checkLinks?'<section><h3>Feature checks</h3>'+checkLinks+'</section>':'')+'</div></details>';
  }).filter(Boolean);
  const coherent=c.available===true&&['defined_cases','passed_cases','failed_cases','unproven_cases','required_loads'].every(key=>valid(c[key]))&&c.defined_cases>0&&c.required_loads>0&&c.passed_cases+c.failed_cases+c.unproven_cases===c.defined_cases;
  const verdict=coherent?'<strong class="'+(c.failed_cases?'director-coral':completeCoverage(b)?'director-mint':'director-amber')+'">'+(c.failed_cases?count(c.failed_cases)+' failed':completeCoverage(b)?'All load cases passed':'Not yet proven')+'</strong><span>'+count(c.passed_cases)+' / '+count(c.defined_cases)+' passed every required load ('+count(c.required_loads)+').</span>':'<strong class=director-amber>No complete load result available</strong>';
  return '<div class=benchmark-tests-verdict><span class=benchmark-tests-label>'+(historical?'Historical cohort':'Saved load run')+'</span>'+verdict+'</div>'+
   '<p class=benchmark-note>'+(historical?count(rows.length)+' recovered IDs of '+count(c.defined_cases)+' selected · '+count(c.current_defined_cases)+' current definitions. Browse saved evidence in Individual load cases.':Array.isArray(options.checks)?'Load cases use different inputs. Feature checks have no linked run results here.':'Feature-check catalog unavailable.')+'</p>'+
   inventoryToolbar(state)+'<div class=benchmark-feature-head aria-hidden=true><span>Feature / available tests</span><span>What it checks</span><span>Saved load result</span></div>'+
   (features.length?features.join(''):families.length||checks.length?noMatches():'<p class=benchmark-empty>Test inventory unavailable from this source.</p>');
 }
 function nativeInventory(b,options,state){
  const inventory=object(b.case_inventory),rows=list(inventory.rows).map(object);
  const historical=object(b.coverage).definitions_scope==='historical';
  if(inventory.schema_version!==1||!rows.length||rows.some(row=>typeof row.id!=='string'||!row.id))
   return '<p class=benchmark-empty>Individual case inventory unavailable from this reader. Family aggregates below remain inspectable; missing individual evidence is not zero tests or a pass.</p>';
  const families=[['all','All oracle families'],...list(b.case_families).map(f=>[text(f.id),text(f.name)])];
  const status=row=>nativeStatus(row,b);
  const filtered=rows.filter(row=>(historical||state.family==='all'||row.family_id===state.family)&&(state.status==='all'||status(row)===state.status)&&matching([row.id,row.name,row.family_name,row.feature_id,row.oracle,row.inputs].join(' '),state.query));
  const page=inventoryPage(filtered,state,historical?'saved case IDs':'native variants');
  const body=page.rows.map(row=>{
   const observed=list(row.observations).map(object);
   const facts=observed.length?table(['Required load','Recorded outcome','Load qualified','Observed at','Saved run','Recorded detail'],observed.map(record=>[
    esc(text(record.load_id)),esc(statusLabel(record.status)),record.qualified===true?'yes':'no',stamp(record.observed_at),runLink(record.run_id,options),esc(text(record.detail))
   ])):'<p>No identity-matched observation is recorded for this definition. Missing evidence does not prove that a workload was executed.</p>';
   const execution={observed:'Observed',unexecuted:'Unexecuted',not_recorded:'Not recorded',unavailable:'Unavailable'}[row.execution]||'Unavailable';
   return ['<strong class="'+(historical?'director-clip':'')+'" title="'+esc(row.id)+'">'+esc(historical?row.id:text(row.family_name))+'</strong>',
    ...(historical?[]:[esc(text(row.inputs))]),
    '<span title="'+esc(execution)+'">'+count(row.observed_loads)+' / '+count(row.required_loads)+'</span>',
    outcome(status(row))+' <span class=dim>'+(historical?(row.failed_loads>0?count(row.failed_loads)+' failed loads':'not qualified'):count(row.passed_loads)+' qualified · '+count(row.failed_loads)+' failed')+'</span>',
    disclosure('native-'+row.id,'Evidence','<p><code>'+esc(row.id)+'</code></p><p>'+esc(text(row.oracle))+'</p>'+facts+'<p>Local outcomes are not all-load qualification.</p>')];
  });
  return '<p class=benchmark-note>'+(historical?count(rows.length)+' recovered IDs of '+count(object(b.coverage).defined_cases)+' selected · historical definitions unavailable':count(rows.length)+' variants · '+count(families.length-1)+' families')+' · '+count(benchmarkLoads(b).length)+' required loads</p>'+
   inventoryToolbar(state,(historical?'':selectControl('family','Oracle family',families,state.family))+selectControl('status','Qualified outcome',[['all','All outcomes'],['FAIL','Failed'],['UNPROVEN','Unproven'],['PASS','Passed all loads']],state.status))+
   (body.length?table(historical?['Saved case ID','Loads observed','Qualified outcome','Receipt']:['Native test / oracle','Consumed inputs','Loads observed','Qualified outcome','Receipt'],body):noMatches())+page.footer;
 }
 function journeyInventory(b,options,state){
  const registry=object(b.journey_inventory),workflows=object(b.workflow_inventory);
  const scope=selectControl('e2e_scope','Journey source',[['product','Registered product journeys'],['load','Under-load workflows']],state.e2e_scope);
  if(state.e2e_scope==='load'){
   const rows=list(workflows.rows).map(object).filter(row=>matching([row.id,row.name,row.kind,row.description].join(' '),state.query));
   const page=inventoryPage(rows,state,'under-load workflow definitions');
   const body=page.rows.map(row=>{
    const records=list(row.observations).map(object),repetitions=records.flatMap(record=>list(record.repetitions));
    const detail=records.length?table(['Load','Observed / requested repetitions','Recorded outcomes','Saved run'],records.map(record=>{
     const reps=list(record.repetitions).map(object),counts={pass:0,fail:0,error:0,skip:0,unknown:0};
     reps.forEach(rep=>{const key=Object.hasOwn(counts,rep.status)?rep.status:'unknown';counts[key]++;});
     return [esc(text(record.load_id)),count(reps.length)+' / '+count(record.requested_repetitions),Object.entries(counts).map(([key,value])=>esc(key)+': '+count(value)).join(' · '),runLink(record.run_id,options)];
    })):'<p>No recorded repetition evidence is linked to this workflow in the selected cohort.</p>';
   return ['<strong title="'+esc(text(row.id))+'">'+esc(text(row.name))+'</strong>',esc(text(row.description)),count(records.length)+' loads · '+count(repetitions.length)+' repetitions','<span class=benchmark-unknown title="Recorded repetitions do not certify the whole journey.">UNPROVEN</span>',disclosure('workflow-'+row.id,'Evidence','<p><code>'+esc(text(row.id))+'</code> · '+esc(text(row.kind))+'</p>'+detail)];
  });
  return '<p class=benchmark-note>'+count(rows.length)+' workload definitions</p>'+inventoryToolbar(state,scope)+
    (workflows.schema_version!==1?'<p class=benchmark-empty>Recorded workflow inventory unavailable; no run or pass is inferred.</p>':body.length?table(['Under-load workflow','What it exercises','Recorded evidence','Whole-journey proof','Inspect'],body):noMatches())+page.footer;
  }
  const rows=list(registry.rows).map(object);
  const surfaces=[...new Set(rows.flatMap(row=>list(row.surfaces)))].filter(value=>typeof value==='string').sort();
  const filtered=rows.filter(row=>(state.surface==='all'||list(row.surfaces).includes(state.surface))&&matching([row.id,row.journey,...list(row.surfaces),...list(row.suites),...list(row.edge_cases),row.gap].join(' '),state.query));
  const page=inventoryPage(filtered,state,'registered journeys');
  const body=page.rows.map(row=>{
   const steps=list(row.recorder_steps).map(object);
   const detail='<p><code>'+esc(text(row.id))+'</code></p><h3>Proving suites</h3><p>'+codes(row.suites)+'</p><h3>Live evidence</h3><p>'+esc(object(row.evidence).reason||'No linked live proof.')+'</p><h3>Fixture gap</h3><p>'+esc(row.gap||'None declared; live certification remains unproven.')+'</p><h3>Named edge cases</h3>'+notes(row.edge_cases)+'<h3>Recorder steps</h3>'+(steps.length?'<ol>'+steps.map(step=>'<li>'+esc(text(step.caption))+' <code>'+esc(text(step.action))+'</code>'+(step.path?' · <code>'+esc(step.path)+'</code>':'')+'</li>').join('')+'</ol>':'<p>No browser recorder is defined.</p>');
   return ['<strong title="'+esc(text(row.id))+'">'+esc(text(row.journey))+'</strong>',codes(row.surfaces),count(list(row.suites).length)+' suites',
    '<span class=director-amber title="'+esc(object(row.evidence).reason||'No linked live proof.')+'">UNPROVEN</span>',
    (row.gap?'<span class=director-amber>Fixture gap</span>':'<span class=dim>No gap declared</span>')+disclosure('journey-'+row.id,'Evidence / steps',detail)];
  });
  return '<p class=benchmark-note>'+count(rows.length)+' journey definitions · live proof unproven</p>'+
   inventoryToolbar(state,scope+selectControl('surface','User surface',[['all','All surfaces'],...surfaces.map(value=>[value,value])],state.surface))+
   (registry.availability!=='available'?'<p class=benchmark-empty>'+esc(registry.reason||'Canonical journey export unavailable. No empty registry or live pass is inferred.')+'</p>':body.length?table(['End-to-end journey','Surfaces','Proving suites','Live proof','Known gap / steps'],body):noMatches())+page.footer+
   disclosure('journey-source','Registry provenance','<p>Source: <code>'+esc(object(registry.source).path||'tests/test.ts')+'</code> · SHA256 <code>'+esc(object(registry.source).sha256||'unavailable')+'</code>. Unknown live results remain unproven.</p>');
 }
 function checkInventory(options,state){
  const rows=list(options.checks).map(object),categories=[...new Set(rows.map(row=>row.category).filter(value=>typeof value==='string'))].sort();
  const filtered=rows.filter(row=>(state.family==='all'||row.category===state.family)&&matching([row.id,row.category,row.kind,row.cost,row.what].join(' '),state.query));
  const page=inventoryPage(filtered,state,'standalone check definitions');
  return '<p class=benchmark-note>'+count(rows.length)+' check definitions</p>'+
   inventoryToolbar(state,selectControl('family','Check area',[['all','All areas'],...categories.map(value=>[value,value])],state.family))+
   (page.rows.length?table(['Check','What it verifies','Area / kind','Cost','Execution'],page.rows.map(row=>['<code>'+esc(text(row.id))+'</code>',esc(text(row.what)),esc(text(row.category))+'<p>'+esc(text(row.kind))+'</p>',esc(text(row.cost))+(row.serial===true?' · serialized':''),'<span class=director-amber title="No saved outcome is linked here. Native passing credit is never borrowed.">UNPROVEN</span>'])):rows.length?noMatches():'<p class=benchmark-empty>Registry unavailable; not zero tests.</p>')+page.footer;
 }
 const shellCommand=args=>list(args).map(value=>{const token=String(value);return /^[A-Za-z0-9_@%+=:,./-]+$/.test(token)?token:"'"+token.replace(/'/g,"'\\''")+"'";}).join(' ');
 function suiteInventory(b,state){
  const registry=object(b.journey_inventory),rows=list(registry.suites).map(object),tiers=[...new Set(rows.map(row=>row.tier).filter(value=>typeof value==='string'))];
  const filtered=rows.filter(row=>(state.tier==='all'||row.tier===state.tier)&&matching([row.id,row.tier,row.description,row.cwd,...list(row.command)].join(' '),state.query)),page=inventoryPage(filtered,state,'suite definitions');
  return '<p class=benchmark-note>'+count(rows.length)+' suites · not run here</p>'+
   inventoryToolbar(state,selectControl('tier','Execution tier',[['all','All tiers'],...tiers.map(value=>[value,value])],state.tier))+
   (registry.availability!=='available'?'<p class=benchmark-empty>Canonical suite export unavailable; no execution is inferred.</p>':page.rows.length?table(['Suite','Tier','What it proves','Directory','Canonical command'],page.rows.map(row=>['<code>'+esc(text(row.id))+'</code>',esc(text(row.tier)),esc(text(row.description)),'<code>'+esc(row.cwd||'.')+'</code>','<code class=benchmark-command title="'+esc(shellCommand(row.command))+'">'+esc(shellCommand(row.command))+'</code>'])):noMatches())+page.footer;
 }
 function testInventory(b,options){
  const state=options.controls||freshControls(),tabs=[['all','By feature'],['native','Individual load cases'],['checks','Feature checks'],['suites','Run commands']];
  const nav='<div class=benchmark-inventory-tabs role=group aria-label="Test inventory kind">'+tabs.map(([id,label])=>'<button type=button class="benchmark-button'+(state.inventory===id?' selected':'')+'" data-benchmark-action=inventory data-value="'+id+'" aria-pressed="'+(state.inventory===id)+'">'+label+'</button>').join('')+'</div>';
  const renderers={all:()=>inventoryOverview(b,options,state),native:()=>nativeInventory(b,options,state),checks:()=>checkInventory(options,state),suites:()=>suiteInventory(b,state)};
  return '<div class=benchmark-inventory>'+nav+(renderers[state.inventory]||renderers.all)()+'</div>';
 }
 const recordedLoads=b=>benchmarkLoads(b).filter(load=>typeof load.id==='string'&&load.id&&typeof load.run_id==='string'&&load.run_id);
 const finishedTraces=new Map(),pendingTraces=new Map();
 const traceKey=(sourceId,runId)=>JSON.stringify([sourceId,runId]);
 async function recordedTrace(sourceId,runId){
  const key=traceKey(sourceId,runId);
  if(finishedTraces.has(key))return finishedTraces.get(key);
  if(pendingTraces.has(key))return pendingTraces.get(key);
  const base='/loadlab/api/source/'+encodeURIComponent(sourceId)+'/runs/'+encodeURIComponent(runId);
  const get=async(suffix,label)=>{
   let response;
   try{response=await fetch(base+suffix,{method:'GET',cache:'no-store'});}
   catch{throw new Error('Recorded '+label+' unavailable: the read-only GET could not complete.');}
   if(!response.ok)throw new Error('Recorded '+label+' unavailable (HTTP '+response.status+').');
   try{return await response.json();}
   catch{throw new Error('Recorded '+label+' unavailable: invalid JSON response.');}
  };
  const pending=(async()=>{
   // Wait for every GET before releasing the in-flight key, even if a required GET fails.
   const [detail,series,events]=await Promise.allSettled([get('','run detail'),get('/series?since=0','time series'),get('/events?since=0','event marks')]);
   if(detail.status!=='fulfilled')throw detail.reason;
   if(series.status!=='fulfilled')throw series.reason;
   const run=object(detail.value);
   if(run.id!==runId)throw new Error('Recorded run identity does not match the selected source/run. No trace is shown.');
   const raw=Array.isArray(series.value)?series.value:Array.isArray(series.value?.points)?series.value.points:series.value?.series;
   if(!Array.isArray(raw))throw new Error('Recorded time-series response has no sample array. Missing telemetry is not zero.');
   const points=raw.filter(point=>point&&numeric(point.t)).slice().sort((a,b)=>a.t-b.t);
   const eventRows=events.status==='fulfilled'?(Array.isArray(events.value)?events.value:events.value?.events):null;
   const data={run,points,invalidTimes:raw.length-points.length,events:Array.isArray(eventRows)?eventRows:[],
    eventNote:!Array.isArray(eventRows)?'Recorded event marks unavailable; only saved run timing marks are shown.':'',
    finished:['done','stopped','error','failed','cancelled','aborted'].includes(run.state)&&numeric(run.ended)};
   if(data.finished)finishedTraces.set(key,data);
   return data;
  })();
  pendingTraces.set(key,pending);
  pending.then(()=>pendingTraces.delete(key),()=>pendingTraces.delete(key));
  return pending;
 }
 function traceWindow(data){
  const {run,points}=data,bounds=[];
  if(numeric(run.started)&&(!numeric(run.ended)||run.ended>=run.started))bounds.push(run.started);
  if(numeric(run.ended)&&(!numeric(run.started)||run.ended>=run.started))bounds.push(run.ended);
  if(points.length)bounds.push(points[0].t,points[points.length-1].t);
  if(bounds.length<2)return null;
  const t0=Math.min(...bounds),t1=Math.max(...bounds);
  return t1>t0?[t0,t1]:null;
 }
 function traceCharts(data){
  const window=traceWindow(data);
  if(!window)return [];
  const {run,points}=data,[t0,t1]=window,marks=[],seen=new Set();
  const mark=(t,label)=>{
   if(!numeric(t)||t<t0||t>t1)return;
   const key=JSON.stringify([t,label]);if(seen.has(key))return;seen.add(key);marks.push({t,label});
  };
  const running=list(run.summary?.running_window);
  const loadStart=numeric(run.running_since)?run.running_since:numeric(run.warmup_until)?run.warmup_until:running[0];
  mark(loadStart,'load starts');
  mark(running[1],'running window ends');
  for(const event of data.events){
   const kind=event?.kind||event?.type;
   if(kind==='fault'||kind==='inject')mark(event.t,typeof (event.name||event.gen)==='string'?(event.name||event.gen):kind);
   if(kind==='phase'&&event.state==='recovering')mark(event.t,'pressure stopped · recovery');
  }
  marks.sort((a,b)=>a.t-b.t);
  const pts=read=>points.map(point=>{const value=read(point);return [point.t,numeric(value)?value:null];});
  const keys=read=>[...new Set(points.flatMap(point=>Object.keys(object(read(point)))))].sort();
  const volume=new Map();
  for(const point of points)for(const [key,value] of Object.entries(object(point.load?.by_op))){
   if(numeric(value))volume.set(key,(volume.get(key)||0)+value);
  }
  const byVolume=(a,b)=>(volume.get(b)||0)-(volume.get(a)||0)||a.localeCompare(b);
  const palette=['#b18bdf','#e78b47','#75bf9d','#65b9be'];
  const requestOps=keys(point=>point.load?.by_op).sort(byVolume),shownOps=requestOps.slice(0,3);
  const latencyOps=keys(point=>({...object(point.load?.p99_ms),...object(point.load?.p50_ms)})).sort(byVolume).slice(0,2);
  const refused=keys(point=>point.load?.shed_s);
  const refusalVolume=new Map(refused.map(key=>[key,points.reduce((sum,point)=>sum+(numeric(point.load?.shed_s?.[key])?point.load.shed_s[key]:0),0)]));
  const shownRefused=refused.sort((a,b)=>refusalVolume.get(b)-refusalVolume.get(a)||a.localeCompare(b)).slice(0,3);
  const common={t0,t1,marks,markLabels:false,h:190,legend:data.finished?'peak':'now'};
  const charts=[
   {...common,title:'Load requests',unit:'requests/s',markLabels:true,
    cap:'Completed Ctx.req calls, not platform traffic or verified goodput. Total + '+shownOps.length+' of '+requestOps.length+' operation traces; absent samples are gaps.',
    series:[{name:'total',color:palette[0],pts:pts(point=>point.load?.ops_s)},...shownOps.map((op,index)=>({name:op,color:palette[index+1],pts:pts(point=>point.load?.by_op?.[op])}))]},
   {...common,title:'Response latency',unit:'ms',log:true,agg:'max',
    cap:'Log scale · HTTP 2xx, preceding 10 s. Solid p99, dashed median; two busiest operations, not whole-run percentiles.',
    series:latencyOps.flatMap((op,index)=>[{name:op+' p99',color:palette[index],pts:pts(point=>point.load?.p99_ms?.[op])},{name:op+' p50',color:palette[index],dash:true,pts:pts(point=>point.load?.p50_ms?.[op])}])},
   {...common,title:'Refusals / errors',unit:'requests/s',agg:'max',
    cap:'Final load-source logical-call outcomes per second; not earlier retry attempts or failed user tasks. '+shownRefused.length+' of '+refused.length+' recorded refusal-code series plus failed calls.',
    series:[...shownRefused.map((code,index)=>({name:'refused ('+code+')',color:'#d6ab67',dash:index>0,pts:pts(point=>point.load?.shed_s?.[code])})),{name:'failed',color:'#e1747d',pts:pts(point=>point.load?.err_s)}]},
   {...common,title:'CP loop delay',unit:'ms',agg:'max',
    cap:'Recorded control-plane scheduling-delay probe; not end-to-end request latency, host pressure or a correctness verdict.',
    series:[{name:'delay',color:palette[1],pts:pts(point=>point.cp?.loop_lag_ms)}]}
  ];
  if(points.some(point=>numeric(point.cp?.rss_mb)))charts.push({...common,title:'CP RSS',unit:'MB',
   cap:'Recorded control-plane process RSS samples; not host memory utilization or proof of a bottleneck.',
   series:[{name:'RSS',color:palette[0],pts:pts(point=>point.cp?.rss_mb)}]});
  if(points.some(point=>numeric(point.cp?.db_conns)))charts.push({...common,title:'DB connections',unit:'connections',
   cap:'Recorded connections held open by the control plane; missing samples are unavailable, not idle.',
   series:[{name:'in use',color:palette[1],pts:pts(point=>point.cp?.db_conns)}]});
  return charts;
 }
 function prepareMetricTimeline(host,record,refresh=false){
  if(record.options.view!=='metrics')return;
  const sourceId=typeof record.options.sourceId==='string'&&record.options.sourceId?record.options.sourceId:null;
  const loads=recordedLoads(object(record.value));
  if(record.traceSource!==sourceId){
   record.traceSource=sourceId;record.controls.trace_load='';record.controls.load='all';record.controls.page=1;
   const query=new URLSearchParams(location.search),requested=query.get('run');
   if((!query.get('source')||query.get('source')===sourceId)&&requested)record.controls.trace_load=loads.find(load=>load.run_id===requested)?.id||'';
  }
  if(!loads.some(load=>load.id===record.controls.trace_load))record.controls.trace_load=loads[0]?.id||'';
  const load=loads.find(load=>load.id===record.controls.trace_load),key=sourceId&&load?traceKey(sourceId,load.run_id):null;
  if(!key){record.timeline={key:null,status:'unavailable',error:!sourceId?'Evidence source identity unavailable. No run is fetched without a selected source.':'No recorded load/run identity is available in this source. Definitions are not recorded runs.'};return;}
  const current=record.timeline;
  if(current?.key===key&&(!refresh||current.status==='loading'||current.data?.finished))return;
  const timeline={key,sourceId,runId:load.run_id,status:'loading',data:current?.key===key?current.data:null,charts:current?.key===key?current.charts:[]};
  record.timeline=timeline;
  const stillSelected=()=>benchmarkMounts.get(host)===record&&record.timeline===timeline&&record.options.sourceId===sourceId&&
   recordedLoads(object(record.value)).some(row=>row.id===record.controls.trace_load&&row.run_id===timeline.runId);
  recordedTrace(sourceId,load.run_id).then(data=>{
   if(!stillSelected())return;
   timeline.status='ready';timeline.data=data;timeline.charts=traceCharts(data);paintBenchmark(host,record);
  },error=>{
   if(!stillSelected())return;
   timeline.status='error';timeline.data=null;timeline.charts=[];timeline.error=error.message;paintBenchmark(host,record);
  });
 }
 function metricTimeline(b,options,state){
  const loads=recordedLoads(b),load=loads.find(row=>row.id===state.trace_load),timeline=options.timeline||{},data=timeline.data;
  const selector='<label class="benchmark-filter metric-trace-selector"><span class=benchmark-sr-label>Recorded load</span><select data-benchmark-control=trace_load aria-label="Recorded load / run" title="'+esc(load?.name||load?.id||'Recorded load')+'"'+(!loads.length?' disabled':'')+'>'+
   (loads.length?loads.map(row=>'<option value="'+esc(row.id)+'"'+(row.id===state.trace_load?' selected':'')+'>'+esc(row.name||row.id)+'</option>').join(''):'<option>No recorded runs available</option>')+'</select></label>';
  let html='<section class=metric-timeline aria-label="Recorded run time-series graphs" data-source-id="'+esc(options.sourceId||'')+'" data-run-id="'+esc(load?.run_id||'')+'"><div class=metric-screen-heading>'+selector+
   '<div class="metric-trace-identity metric-run-meta"><span title="Evidence source: '+esc(options.sourceId||'unavailable')+'">'+esc(options.sourceLabel||options.sourceId||'unavailable')+'</span><span title="Run: '+esc(load?.run_id||'unavailable')+'">'+runLink(load?.run_id,options,'Receipt')+'</span></div></div>';
  if(timeline.status==='error'||timeline.status==='unavailable')return html+'<p class="benchmark-empty metric-trace-error" role=status>'+esc(timeline.error)+'</p></section>';
  if(timeline.status!=='ready')html+='<p class=metric-trace-state role=status>'+(data?'Refreshing this run’s recorded snapshot…':'Loading selected source/run detail and recorded samples…')+'</p>';
  if(!data)return html+'</section>';
  const {run,points}=data,window=traceWindow(data),running=list(run.summary?.running_window),evidenceWindow=object(run.summary?.evidence?.window);
  const startDate=window?stamp(window[0]).slice(0,10):'time unavailable',endDate=window?stamp(window[1]).slice(0,10):startDate;
  html+='<div class="metric-trace-window metric-run-meta"><span>'+count(points.length)+' samples</span><span>'+startDate+(endDate!==startDate?' → '+endDate:'')+' UTC</span>'+
   (run.state!=='done'?'<span>'+esc(statusLabel(run.state))+'</span>':'')+outcome(run.summary?.verdict)+outcome(eligibleObjective(b)?'SCORE ELIGIBLE':'SCORE BLOCKED')+'</div>';
  if(data.invalidTimes)html+='<p class=benchmark-note>'+count(data.invalidTimes)+' invalid-timestamp samples omitted.</p>';
  if(data.eventNote)html+='<p class="benchmark-note director-amber">Event marks unavailable.</p>';
  if(!points.length)html+='<p class=benchmark-empty>No recorded telemetry samples in this run. A missing series is not a healthy zero.</p>';
  if(!window)return html+'<p class=benchmark-empty>No valid recorded time window for axis plots. Exact run and summary receipts remain available; no timeline is invented.</p></section>';
  html+='<div class=metric-chart-grid>'+list(timeline.charts).map((chart,index)=>'<section class=metric-trace-card aria-label="'+esc(chart.title)+'"><div data-metric-chart="'+index+'"></div></section>').join('')+'</div>';
  if(!points.some(point=>numeric(point.cp?.rss_mb)))html+='<p class=benchmark-note>CP RSS: not recorded.</p>';
  if(!points.some(point=>numeric(point.cp?.db_conns)))html+='<p class=benchmark-note>DB connections: not recorded.</p>';
  return html+disclosure('trace-window','Run evidence','<p>Source: '+esc(options.sourceLabel||options.sourceId||'unavailable')+' <code>'+esc(options.sourceId||'unavailable')+'</code> · load: '+esc(load?.name||load?.id||'unavailable')+' · run: '+runLink(load?.run_id,options)+'</p><p>Full trace (UTC): '+(window?stamp(window[0])+' → '+stamp(window[1]):'unavailable')+'</p><p>Run timing (UTC): '+stamp(run.started)+' → '+stamp(run.ended)+'. Running window (UTC): '+(running.length===2?stamp(running[0])+' → '+stamp(running[1]):stamp(evidenceWindow.start)+' → '+stamp(evidenceWindow.end))+'.</p><p>Trace extent includes warmup/recovery; it is not the ledger’s independent summary window. Gaps are unavailable, not zero. Diagnostic traces do not prove host health, whole-journey correctness or an optimization win.</p>'+(data.eventNote?'<p>'+esc(data.eventNote)+'</p>':''))+'</section>';
 }
 function metricInventory(b,options){
  const state=options.controls||freshControls(),loads=benchmarkLoads(b),rows=loads.flatMap(load=>list(load.metrics).map(metric=>({...object(metric),load_id:load.id,load_name:load.name,run_id:load.run_id})));
  const filtered=rows.filter(row=>(state.load==='all'||row.load_id===state.load)&&matching([row.id,row.name,row.meaning,row.load_name,row.unit,row.qualification].join(' '),state.query)),page=inventoryPage(filtered,state,'recorded metrics');
  const eligible=eligibleObjective(b);
  return metricTimeline(b,options,state)+
   disclosure('metric-score','Score · '+(eligible?'eligible':'blocked'),objective(b))+
   '<div class=benchmark-inventory><h2 class=benchmark-section-title>Measurements · '+count(rows.length)+'</h2>'+
   inventoryToolbar(state,selectControl('load','Ledger required load',[['all','All loads · separate rows'],...loads.map(load=>[text(load.id),typeof load.name==='string'?load.name:text(load.id)])],state.load))+
   (page.rows.length?table(['Metric','Load','Value','Unit / direction','Window','Receipt'],page.rows.map(row=>{
    const window=list(row.window),duration=window.length===2&&window.every(numeric)&&window[1]>=window[0]?num(window[1]-window[0])+' s':'unavailable';
    const detail='<p>'+esc(row.meaning||'Meaning unavailable')+'</p><p>Recorded window: '+metricWindow(row)+'</p><p>Qualification: '+esc(row.qualification||'unavailable')+'</p>'+runLink(row.run_id,options,'Full run measurements');
    return ['<strong title="'+esc(row.meaning||'Meaning unavailable')+'">'+esc(row.name||statusLabel(row.id))+'</strong>',esc(row.load_name||row.load_id),
     num(row.value),esc(row.unit||'unavailable')+' · '+esc(['lower','higher'].includes(row.direction)?row.direction:'context'),duration,disclosure('metric-'+row.load_id+'-'+row.id,'Evidence',detail)];
   })):rows.length?noMatches():'<p class=benchmark-empty>No recorded metrics; unavailable values are not healthy zeros.</p>')+page.footer+'</div>'+
   disclosure('metric-populations','Measurement method','<p>Each summary keeps its own source, window, unit and qualification. Ledger filters/pages are independent of timeline selection. HTTP success is not verified goodput. Transport attempts, logical calls, workflow repetitions and compared bytes have different denominators. Incompatible windows are never pooled.</p>');
 }
 function renderBenchmark(value,options={}){
  const b=object(value),view=['overview','tests','e2e','loads','metrics'].includes(options.view)?options.view:'overview';
  if(b.schema_version!==1||!Object.keys(object(b.baseline)).length)return '<section class="benchmark-summary benchmark-view-'+view+'" aria-label="Benchmark evidence"><h2>Benchmark evidence unavailable</h2><p>Missing data is not zero or a pass. Historical receipts and Production smoke cannot certify this case bank.</p><p class=benchmark-note>Speed score: <strong>null · blocked</strong>. Required correctness and pinned evidence have not been established.</p></section>';
  let html='<section class="benchmark-summary benchmark-view-'+view+'" aria-label="Benchmark evidence">';
  if(view==='overview'){
   html+=directorOverview(b,options);
  }else if(view==='tests'){
   html+=testInventory(b,options)+disclosure('test-method','Evidence, oracles and feature references',
    '<p>'+esc(object(b.case_inventory).scope||'Case provenance unavailable.')+'</p>'+disclosure('oracle-families','Oracle families',oracleFamilies(b))+caseBlockerDetails(b,true)+disclosure('test-failures','Failure receipts',failures(b,options))+featureCatalog(b)+provenance(b,options));
  }else if(view==='e2e'){
   html+='<div class=benchmark-inventory>'+journeyInventory(b,options,{...(options.controls||freshControls()),inventory:'e2e'})+'</div>';
  }else if(view==='metrics'){
   html+=metricInventory(b,options);
  }else{
   html+='<p class=benchmark-note>'+count(benchmarkLoads(b).length)+' required loads · '+count(object(b.load_space).planned_payloads)+' config definitions</p>'+loadTable(b,options)+
    disclosure('load-method','Method','<p>Configuration counts are definitions, not executed runs. Local outcomes apply only to that load. A case qualifies only across all eight loads; failed, missing or unqualified evidence blocks the score.</p>')+disclosure('load-score','Score · '+(eligibleObjective(b)?'eligible':'blocked'),objective(b));
  }
  return html+(view==='tests'?'':provenance(b,options))+'</section>';
 }
 const benchmarkMounts=new WeakMap();
 function paintBenchmark(host,record){
  prepareMetricTimeline(host,record);
  const active=document.activeElement,inside=host.contains(active),control=inside?active.dataset?.benchmarkControl:null;
  const selection=control&&typeof active.selectionStart==='number'?[active.selectionStart,active.selectionEnd]:null;
  const html=renderBenchmark(record.value,{...record.options,controls:record.controls,timeline:record.timeline});
  if(record.html===html)return;
  const opened=new Set([...host.querySelectorAll('details[open][data-benchmark-key]')].map(node=>node.dataset.benchmarkKey));
  const focused=inside?active.closest('details[data-benchmark-key]')?.dataset.benchmarkKey:null;
  const focusedHref=inside&&active.tagName==='A'?active.getAttribute('href'):null;
  const scrolls=[...host.querySelectorAll('.scroll')].map(node=>[node.scrollLeft,node.scrollTop]);
  const atlasSelection=host.querySelector('.director-atlas a[tabindex="0"]')?.getAttribute('href');
  host.innerHTML=html;
  if(record.options.view==='metrics')list(record.timeline?.charts).forEach((chart,index)=>{
   const element=host.querySelector('[data-metric-chart="'+index+'"]');if(element)BenchCharts.draw(element,chart);
  });
  host.querySelectorAll('details[data-benchmark-key]').forEach(node=>{node.open=opened.has(node.dataset.benchmarkKey);if(!control&&!focusedHref&&focused===node.dataset.benchmarkKey)node.querySelector('summary')?.focus({preventScroll:true});});
  host.querySelectorAll('.scroll').forEach((node,index)=>{if(scrolls[index]){node.scrollLeft=scrolls[index][0];node.scrollTop=scrolls[index][1];}});
  const atlas=host.querySelector('.director-atlas');
  if(atlas&&atlasSelection){
   for(const link of atlas.children)if(link.getAttribute('href')===atlasSelection){
    atlas.firstElementChild.tabIndex=-1;link.tabIndex=0;break;
   }
  }
  if(control){
   const input=[...host.querySelectorAll('[data-benchmark-control]')].find(node=>node.dataset.benchmarkControl===control);
   input?.focus({preventScroll:true});
   if(input&&selection)input.setSelectionRange(...selection);
  }else if(focusedHref)[...host.querySelectorAll('a[href]')].find(node=>node.getAttribute('href')===focusedHref)?.focus({preventScroll:true});
  record.html=html;
 }
 function mountBenchmark(host,value,options={}){
  if(!host)return;
  let record=benchmarkMounts.get(host);
  if(!record){
   record={value,options,controls:freshControls(),html:null};
   if(options.view==='e2e')record.controls.inventory='e2e';
   if(options.view==='tests'){
    const query=new URLSearchParams(location.search).get('test_query');
    if(query){record.controls.inventory='native';record.controls.query=query.slice(0,256);}
   }
   benchmarkMounts.set(host,record);
   const change=event=>{
    const control=event.target.closest('[data-benchmark-control]');
    if(!control||!host.contains(control))return;
    const key=control.dataset.benchmarkControl;
    if(!Object.hasOwn(record.controls,key)||record.controls[key]===control.value)return;
    record.controls[key]=control.value;if(key!=='trace_load')record.controls.page=1;paintBenchmark(host,record);
   };
   host.addEventListener('input',change);host.addEventListener('change',change);
   host.addEventListener('keydown',event=>{
    const cell=event.target.closest('.director-atlas a');
    if(!cell||!host.contains(cell)||!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End'].includes(event.key))return;
    const atlas=cell.parentElement,index=Number(cell.dataset.atlasIndex);
    const columns=getComputedStyle(atlas).gridTemplateColumns.split(' ').length;
    const next=event.key==='Home'?0:event.key==='End'?atlas.children.length-1:
     index+(event.key==='ArrowLeft'?-1:event.key==='ArrowRight'?1:event.key==='ArrowUp'?-columns:columns);
    event.preventDefault();
    if(next<0||next>=atlas.children.length||next===index)return;
    cell.tabIndex=-1;atlas.children[next].tabIndex=0;atlas.children[next].focus();
   });
   host.addEventListener('click',event=>{
    const button=event.target.closest('button[data-benchmark-action]');
    if(!button||!host.contains(button)||button.disabled)return;
    const action=button.dataset.benchmarkAction;
    if(action==='inventory'){
     const kind=button.dataset.value;if(!['all','native','e2e','checks','suites'].includes(kind))return;
     record.controls={...freshControls(),inventory:kind};
    }else if(action==='family'){
     const kind=button.dataset.inventory;if(!['native','checks'].includes(kind))return;
     record.controls={...freshControls(),inventory:kind,family:button.dataset.value,query:record.controls.query};
    }else if(action==='reset'){
     record.controls={...freshControls(),inventory:record.controls.inventory,e2e_scope:record.controls.e2e_scope,trace_load:record.controls.trace_load};
    }else if(action==='page'){
     const page=Number(button.dataset.value);if(!Number.isSafeInteger(page)||page<1)return;record.controls.page=page;
    }else return;
    paintBenchmark(host,record);
    if(action==='family')host.querySelector('[data-benchmark-control=family]')?.focus({preventScroll:true});
    else if(action==='inventory')host.querySelector('[data-benchmark-action=inventory][aria-pressed=true]')?.focus({preventScroll:true});
   });
  }
  record.value=value;record.options=options;prepareMetricTimeline(host,record,true);paintBenchmark(host,record);
 }
 function render(e,options={}){
  if(e?.version!==1)return '<div class=meta>Detailed measurement evidence unavailable for this instrument. Historical outcomes remain unchanged; missing measurements are not zero or passing results.</div>';
  const r=e.requests||{},f=e.file_verification||{},w=e.window||{},outcomes=r.outcomes||{};
  let html='<div class=evidence-metrics data-evidence-version="1"><h3>How this run was measured</h3><p>Inspect one evidence scope at a time. These are recorded observations, not a new PASS verdict or a pool of comparable runs.</p>'+
   '<details data-disclosure="evidence-identity"><summary>Window, instrument and runtime identity</summary><div class=evidence-detail>'+
   '<p class=meta>Window: '+stamp(w.start)+' → '+stamp(w.end)+' · '+num(w.duration_s)+' s · '+esc(w.selection||'unavailable')+'</p>';
  html+='<div class=meta>Scenario: '+esc(e.source?.scenario_id||'custom / legacy')+' · actual configuration '+esc(e.source?.configuration_signature||'unavailable')+' · '+(e.source?.customized===true?'customized, not the nominal preset':'nominal match not inferred without recorded identity')+' · observed product '+esc(e.source?.product_identity||'unavailable')+'</div>';
  html+='<div class=meta>Instrument SHA256: '+esc(e.source?.instrument_sha256||'unavailable')+' · baseline identity: '+esc(e.source?.baseline_identity||'unavailable')+'. Each receipt stands alone; incompatible runs are not pooled.</div>';
  const identity=e.source?.product_observation;
  html+='<div class=meta>Runtime stability: '+esc(identity?.stable===true?'matching before/after CP and host snapshots':identity?.stable===false?'CHANGED — comparison blocked':'unproven — comparison blocked')+'. '+esc(identity?.scope||'Legacy receipts have no host kernel, boot or running-agent identity proof.')+'</div>';
  html+='</div></details><details data-disclosure="evidence-requests"><summary>Requests, refusal and response timing</summary><div class=evidence-detail><p>Rates use the recorded completion window, in calls/second. They describe tracked traffic, not total platform throughput. Lower wall latency is desirable only after correctness is established.</p>';
  html+=table(['Tracked completions/s','HTTP 2xx responses/s','Oracle-verified request goodput/s'],[[num(r.completed_per_s),num(r.response_2xx_per_s),num(r.correctness_goodput_per_s)]]);
  html+='<p class=meta>'+esc(r.scope||'Request sampling scope unavailable')+'. '+esc(r.correctness_goodput_unavailable_reason||'HTTP success alone does not prove correct work.')+'</p>';
  const attempts=r.attempts||{},attemptOutcomes=attempts.outcomes||{};
  html+=table(['Completion cohort','Observed','HTTP 2xx','Other 4xx','HTTP 429','HTTP 503','Other 5xx','Transport failures','Other outcomes'],[
   ['Logical calls',num(r.n),...['2xx','other4xx','429','503','other5xx','transport','other'].map(k=>num(outcomes[k]))],
   ['Transport invocations · '+esc(attempts.availability||'unavailable'),num(attempts.n),...['2xx','other4xx','429','503','other5xx','transport','other'].map(k=>num(attemptOutcomes[k]))]]);
  html+='<p class=meta>Transport invocations and logical calls are separate completion-window cohorts; their ratio is not a retry rate. '+esc(attempts.scope||'Earlier refusals are unavailable for this legacy instrument, not zero. A transport invocation is not a packet count or an internal redirect count.')+'</p>';
  const retries=r.retries||{},waits=retries.waits||{};
  html+='<details data-disclosure="evidence-retries"><summary>Retry decisions and measured waiting · '+esc(retries.availability||'unavailable')+'</summary><div class=evidence-detail>'+
   table(['Retry decisions','After 429','After 503','Completed waits','Measured wait overlap with window'],[[num(retries.decisions_n),num(retries.by_status?.['429']),num(retries.by_status?.['503']),num(waits.completed_n),ms(waits.overlap_actual_ms)]])+
   table(['Completed wait distribution','Samples','p50','p95','p99','Maximum'],[distRow('Requested sleep',waits.requested_ms),distRow('Actual monotonic sleep',waits.actual_ms)])+
   '<p class=meta>'+esc(retries.scope||'Retry decisions unavailable.')+' '+esc(waits.scope||'Measured sleep unavailable; wall minus last attempt is not pure backoff.')+' Wait overlap is a sum of milliseconds across calls, not elapsed utilization.</p></div></details>';
  const latency=r.latency||{};
  html+=table(['User wall latency','Samples','p50','p95','p99','Maximum'],['all','success','failed'].map(k=>distRow(({all:'All outcomes',success:'HTTP 2xx only',failed:'Non-2xx outcomes'})[k],latency[k]?.wall_ms)));
  html+='<p class=meta>Tail estimates marked sparse have fewer than 20 samples for p95 or 100 for p99. This is order-statistic resolution, not a confidence interval or an SLA proof. Failed responses remain in the all-outcome distribution.</p>';
  html+='<details data-disclosure="evidence-other-request-scopes"><summary>Case and victim request observations</summary><div class=evidence-detail>'+otherRequestScopes(e)+'</div></details>';
  html+='</div></details><details data-disclosure="evidence-files"><summary>Independent file oracles and preservation journeys</summary><div class=evidence-detail>';
  if(f.availability==='observed'){
   const totals=f.totals||{};
   html+='<h3>Independent file-oracle evidence</h3>'+table(['Recorded comparison counter','Count'],Object.entries(totals).map(([k,v])=>[esc(counterNames[k]||name(k)),num(v)]));
   html+='<p class=meta>'+esc(f.scope||'')+' · Checkpoints per observation second: '+num(f.verified_checkpoints_per_s)+' · logical comparison bytes/s: '+num(f.verified_logical_bytes_per_s)+' · denominator '+num(f.denominator_s)+' s. Repeated reads are logical comparison bytes, not unique persisted bytes or a completed-lifecycle count.</p>';
   if('atomic_valid_reads' in totals)html+='<p class=meta>Checkpoint byte/read counters exclude the separately counted concurrent atomic A/B observations. Neither counter is total wire throughput.</p>';
   const checks=Object.entries(f.by_check||{});
   if(checks.length)html+='<h3>File-journey outcomes</h3>'+table(['Preservation journey','Observations','Pass','Fail','Skip','Error'],checks.map(([id,v])=>[esc(options.checkName?.(id)||name(id)),num(v.observations),...['pass','fail','skip','error'].map(k=>num(v.outcomes?.[k]))]))+'<p class=meta>A journey can fail before a later checkpoint, for example when a fork or clone is refused. Zero byte mismatches do not mean that every lifecycle completed successfully.</p>';
  }else html+='<p class=meta>File verification counters unavailable: no recorded independent file-oracle observations. No file durability is inferred from HTTP success.</p>';
  html+='</div></details><details data-disclosure="evidence-generators"><summary>Configured versus achieved load and payload bytes</summary><div class=evidence-detail><p>Offered, sent and completed rates are distinct measurements, in operations/second. They explain the pressure achieved, not whether user work was correct.</p>';
  const configured=e.generators?.configured||[],recorded=e.generators?.recorded||{};
  if(configured.length){
   html+='<h3>Configured versus achieved load</h3>'+table(['Load condition','Configured level','Nominal offered/s','Observed arrivals/s','Sent/s','Completed in cohort window/s','Harness share'],configured.map(g=>{const v=recorded[g.gen]||{};return [esc(options.generatorName?.(g.gen)||name(g.gen))+' <span class=cid>'+esc(g.gen)+'</span>',numeric(g.rate_x)?num(g.rate_x)+'× nominal rate':numeric(g.intensity)?num(g.intensity)+' intensity':'unavailable',num(v.offered_per_s),num(v.achieved_offered_per_s),num(v.sent_per_s),num(v.completed_per_s),num(v.harness_share)];}));
   html+='<p class=meta>Open-loop rates use the generator’s own scored arrival cohort, not the engine completion window. Harness share includes warmup; harness count, when recorded, describes the scored cohort. Closed-loop generators have no independently scheduled offered request rate.</p>';
   html+=table(['Load condition','Mode','Status','Completed rounds','Recorded operations','Offered cohort seconds','Scored harness arrivals'],configured.map(g=>{const v=recorded[g.gen]||{};return [esc(options.generatorName?.(g.gen)||name(g.gen)),esc(name(v.kind||'unavailable')),esc(v.status||'unavailable'),num(v.rounds),num(v.operations),num(v.offered_span_s),num(v.harness_n)];}));
  }
  const fileLoads=Object.entries(recorded).filter(([,v])=>v.file_transfers);
  if(fileLoads.length)html+='<h3>Verified file-pressure payload · generator lifetime</h3>'+table(['Load condition','Verified roundtrips','Upload payload bytes','Download payload bytes','Recorded scope'],fileLoads.map(([id,v])=>[esc(options.generatorName?.(id)||name(id)),num(v.file_transfers.verified_file_roundtrips),num(v.file_transfers.verified_upload_payload_bytes),num(v.file_transfers.verified_download_payload_bytes),esc(v.file_transfers.scope||'unavailable')]))+'<p>These payload bytes belong to each generator’s recorded lifetime, not the request completion window. They are not wire throughput or unique persisted data.</p>';
  if(!configured.length&&!fileLoads.length)html+='<p>Generator measurements unavailable. No achieved pressure is inferred from the configured preset alone.</p>';
  html+='</div></details><details data-disclosure="evidence-workflows"><summary>Workflow repetitions, operation and step timing</summary><div class=evidence-detail>';
  const wfs=Object.entries(e.workflows||{});
  if(wfs.length){
   html+='<h3>User workflow repetitions</h3>'+table(['Workflow','Observed / required','Recorded grades','Missing','Pass','Fail','Skip','Error','Unknown'],wfs.map(([id,v])=>[esc(options.workflowName?.(id)||name(id))+' <span class=cid>'+esc(id)+'</span>',num(v.observed_repetitions)+' / '+num(v.required_repetitions),grades(v),num(v.missing_repetitions),...['pass','fail','skip','error','unknown'].map(k=>num(v.outcomes?.[k]))]));
   html+='<p class=meta>Observed repetitions are not automatically successful journeys. Missing, skipped and failed repetitions remain visible. No whole-workflow correctness goodput is inferred without a recorded whole-workflow oracle.</p>';
  }
  {
   const ops=Object.entries(r.by_operation||{});
   if(ops.length)html+='<h3>Per-operation latency and client waiting</h3>'+table(['Operation','Samples','All p95','All p99','Failed p95','Last-attempt p95','Earlier attempts / client wait p95'],ops.map(([id,v])=>[esc(options.operationName?.(id)||name(id)),num(v.n),tail(v.latency?.all?.wall_ms,95),tail(v.latency?.all?.wall_ms,99),tail(v.latency?.failed?.wall_ms,95),tail(v.latency?.all?.last_attempt_ms,95),tail(v.latency?.all?.client_wait_ms,95)]))+'<p class=meta>'+esc(r.timing_scope||'Client wait is total wall time minus the last attempt: earlier attempts, backoff and overhead, not pure server or backoff time.')+'</p>';
   const steps=wfs.flatMap(([id,v])=>Object.entries(v.steps||{}).map(([step,d])=>distRow((options.workflowName?.(id)||name(id))+' · '+name(step),d.all).concat(num(d.failed?.n))));
   if(steps.length)html+='<h3>Measured workflow step latency</h3>'+table(['Workflow / step','Samples','p50','p95','p99','Maximum','Failed observations'],steps)+'<p class=meta>These distributions describe repetition-level step observations, sometimes per-repetition timing medians, not pooled underlying request latencies. They include recorded drain after the running window. A completed step does not prove that its whole workflow passed.</p>';
  }
  if(!wfs.length&&!Object.keys(r.by_operation||{}).length)html+='<p>Workflow and per-operation measurements unavailable for this instrument.</p>';
  html+='</div></details><details data-disclosure="evidence-recovery"><summary>Recovery after pressure stops · separate evidence</summary><div class=evidence-detail>';
  const recovery=e.recovery;
  if(!recovery||!recovery.requested_s){
   html+='<p class=meta>Not measured by this run. Stress success does not prove post-load recovery.</p>';
  }else{
   html+='<p class=meta>Requested '+num(recovery.requested_s)+' s · evidence '+esc(recovery.availability||'unavailable')+' · <strong>'+esc(recovery.verdict||'UNPROVEN')+'</strong> · generator shutdown '+(recovery.shutdown_verified===true?'verified':'NOT verified')+'. Recovery success cannot erase a stress failure; observations are not pooled with stress.</p>';
   html+='<p class=meta>Recovery window: '+stamp(recovery.window?.[0])+' → '+stamp(recovery.window?.[1])+'</p>';
   if(recovery.verdict_reasons?.length)html+='<ul>'+recovery.verdict_reasons.map(x=>'<li>'+esc(x.detail||x.code||x)+'</li>').join('')+'</ul>';
   const checks=Object.entries(recovery.checks||{});
   if(checks.length)html+=table(['Fresh post-load check','Pass','Fail','Skip','Error'],checks.map(([id,v])=>[esc(options.checkName?.(id)||name(id)),...['pass','fail','skip','error'].map(k=>num(v[k]))]));
   const workflows=Object.entries(recovery.workflows||{});
   if(workflows.length)html+=table(['Post-load workflow','Observed / required','Recorded grades','Missing','Pass','Fail','Skip','Error','Unknown'],workflows.map(([id,v])=>[esc(options.workflowName?.(id)||name(id)),num(v.observed_repetitions)+' / '+num(v.required_repetitions),grades(v),num(v.missing_repetitions),...['pass','fail','skip','error','unknown'].map(k=>num(v.outcomes?.[k]))]));
   const files=recovery.file_verification;
   if(files?.availability==='observed')html+=table(['Post-load file-oracle counter','Count'],Object.entries(files.totals||{}).map(([k,v])=>[esc(counterNames[k]||name(k)),num(v)]));
   html+='<p class=meta>First observed success of every selected correctness check: '+num(recovery.first_observed_full_check_success_delay_s)+' s after verified pressure shutdown. '+esc(recovery.full_check_success_scope||'Unavailable is not zero and not proof of system-wide recovery.')+'</p>';
  }
  return html+'</div></details></div>';
 }
 return {render,renderBenchmark,mountBenchmark};
})();
"""


def inject(html):
    style = """<style>
.benchmark-summary,.evidence-metrics{min-width:0;overflow-wrap:anywhere;font-size:14px;line-height:1.65;color:var(--fg)}
.benchmark-summary h2{font-size:clamp(22px,3vw,29px);line-height:1.25;letter-spacing:-.025em;font-weight:600;margin:0 0 12px;max-width:800px}
.benchmark-summary h3,.evidence-metrics h3{font-size:15px;line-height:1.5;font-weight:600;letter-spacing:-.01em;margin:0 0 12px;color:var(--fg)}
.benchmark-summary p,.evidence-metrics p{font-size:14px;line-height:1.65;margin:8px 0 12px;color:var(--mut)}
.benchmark-summary .benchmark-intro{margin:0 0 24px}.benchmark-summary .benchmark-intro>p:last-child{max-width:760px}
.benchmark-summary .benchmark-eyebrow{font-size:11px;text-transform:uppercase;letter-spacing:.09em;color:var(--mut);margin:0 0 10px}
.benchmark-summary .benchmark-note,.benchmark-summary .benchmark-summary-note,.evidence-metrics .meta{font-size:12px;line-height:1.65;color:var(--mut)}
.benchmark-summary .benchmark-block{margin:28px 0}.benchmark-summary .benchmark-section-heading{display:flex;align-items:baseline;justify-content:space-between;gap:12px;flex-wrap:wrap}.benchmark-summary .benchmark-section-heading a{font-size:13px}
.benchmark-summary .benchmark-outcomes{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:20px;margin:24px 0 12px;padding:20px 0;border-top:1px solid var(--line);border-bottom:1px solid var(--line)}
.benchmark-summary .benchmark-outcomes div{min-width:0}.benchmark-summary .benchmark-outcomes dt{font-size:13px;color:var(--mut);line-height:1.5}.benchmark-summary .benchmark-outcomes dd{font-size:clamp(22px,4vw,32px);font-weight:600;letter-spacing:-.025em;line-height:1.3;margin:8px 0 0;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
.benchmark-summary .benchmark-fail{color:var(--bad,#ef4444)}.benchmark-summary .benchmark-pass{color:var(--ok,#22c55e)}.benchmark-summary .benchmark-unknown{color:var(--mut)}
.benchmark-summary .benchmark-verdict{font-size:12px;font-weight:500;letter-spacing:.025em;white-space:nowrap;min-width:max-content;max-width:none}
.benchmark-summary .benchmark-failures{list-style:none;padding:0;margin:0}.benchmark-summary .benchmark-failures>li{display:grid;grid-template-columns:minmax(0,1fr) minmax(140px,220px);gap:16px;padding:16px 0;border-bottom:1px solid var(--line)}.benchmark-summary .benchmark-failures>li:first-child{border-top:1px solid var(--line)}.benchmark-summary .benchmark-failures strong{font-size:14px;font-weight:500;color:var(--fg)}.benchmark-summary .benchmark-failures p{margin:4px 0 0}.benchmark-summary .benchmark-failures details{align-self:start}
.benchmark-summary .benchmark-load-preview{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 28px;list-style:none;margin:0;padding:0}.benchmark-summary .benchmark-load-preview li{display:flex;gap:16px;justify-content:space-between;align-items:baseline;min-width:0;padding:12px 0;border-bottom:1px solid var(--line);font-size:13px;color:var(--fg)}.benchmark-summary .benchmark-load-preview li>span:last-child{text-align:right;flex:none;max-width:45%}.benchmark-summary .benchmark-load-preview small{display:block;font-size:11px;color:var(--mut);margin-top:2px}
.benchmark-summary .benchmark-objective{margin:28px 0;padding:20px 0;border-top:1px solid var(--line);border-bottom:1px solid var(--line)}.benchmark-summary .benchmark-objective h3{display:flex;justify-content:space-between;align-items:baseline;flex-wrap:wrap;gap:8px 20px}.benchmark-summary .benchmark-score{font-size:16px;font-weight:500;font-variant-numeric:tabular-nums}.benchmark-summary .benchmark-objective p:last-child{margin-bottom:0}
.benchmark-summary .scroll,.evidence-metrics .scroll{max-width:100%;overflow-x:auto;overscroll-behavior-x:contain;-webkit-overflow-scrolling:touch}
.benchmark-summary table,.evidence-metrics table{width:100%;border-collapse:collapse;table-layout:auto;font-variant-numeric:tabular-nums}
.benchmark-summary th,.evidence-metrics th{font-size:11px;font-weight:500;line-height:1.5;text-align:left;letter-spacing:.025em;color:var(--mut);padding:10px 12px;border-bottom:1px solid var(--line);white-space:normal;vertical-align:bottom}
.benchmark-summary td,.evidence-metrics td{font-size:13px;line-height:1.6;padding:16px 12px;border-bottom:1px solid var(--line);vertical-align:top;white-space:normal;text-overflow:clip;overflow:visible;min-width:72px}
.benchmark-summary th:first-child,.benchmark-summary td:first-child,.evidence-metrics th:first-child,.evidence-metrics td:first-child{padding-left:0}
.benchmark-summary th:last-child,.benchmark-summary td:last-child,.evidence-metrics th:last-child,.evidence-metrics td:last-child{padding-right:0}
.benchmark-summary td strong{font-weight:500}.benchmark-summary td p{font-size:12px;line-height:1.6;margin:6px 0}.benchmark-summary td small{font-size:11px;color:var(--mut)}.benchmark-view-tests>.scroll>table{min-width:740px}.benchmark-view-tests>.scroll td:first-child{min-width:260px;max-width:430px}.benchmark-view-loads>.scroll>table{min-width:980px}.benchmark-view-loads>.scroll td:first-child{min-width:180px;max-width:280px}.benchmark-view-loads>.scroll td:nth-child(4){min-width:160px;max-width:240px}.benchmark-view-loads>.scroll td:last-child{min-width:220px;max-width:320px}
.benchmark-summary .benchmark-section-title{font-size:16px;margin:0 0 18px;font-weight:500}.benchmark-summary td details{border:0;margin:8px 0 0;padding:0}.benchmark-summary td details>summary{padding:0;font-size:12px;color:var(--mut)}
.benchmark-summary .benchmark-inline-counts{display:grid;grid-template-columns:repeat(2,minmax(70px,1fr));gap:8px 16px;margin:0}.benchmark-summary .benchmark-inline-counts dt{font-size:11px;color:var(--mut)}.benchmark-summary .benchmark-inline-counts dd{margin:0;font-size:14px;color:var(--fg)}.benchmark-summary .benchmark-load-metrics{margin:12px 0}.benchmark-summary .benchmark-load-metrics>div{margin:6px 0}.benchmark-summary .benchmark-load-metrics dt{font-size:11px;color:var(--mut)}.benchmark-summary .benchmark-load-metrics dd{margin:0;font-size:13px;color:var(--fg)}
.benchmark-summary details,.evidence-metrics details{min-width:0;background:transparent;border:1px solid var(--line);border-radius:6px;margin:12px 0 0}.benchmark-summary summary,.evidence-metrics summary{display:flex;align-items:baseline;gap:12px;min-width:0;font-size:13px;font-weight:400;line-height:1.55;color:var(--mut);padding:12px 14px;cursor:pointer;list-style:none;overflow-wrap:anywhere}.benchmark-summary summary::-webkit-details-marker,.evidence-metrics summary::-webkit-details-marker{display:none}.benchmark-summary summary::after,.evidence-metrics summary::after{content:"+";margin-left:auto;flex:none;color:var(--dim)}.benchmark-summary details[open]>summary,.evidence-metrics details[open]>summary{color:var(--fg);border-bottom:1px solid var(--line)}.benchmark-summary details[open]>summary::after,.evidence-metrics details[open]>summary::after{content:"−"}
.benchmark-summary .benchmark-detail,.evidence-metrics .evidence-detail{padding:16px;min-width:0}.benchmark-summary .benchmark-detail>:first-child,.evidence-metrics .evidence-detail>:first-child{margin-top:0}.benchmark-summary .benchmark-detail>:last-child,.evidence-metrics .evidence-detail>:last-child{margin-bottom:0}.benchmark-summary .benchmark-detail table,.evidence-metrics table{min-width:460px}.benchmark-summary .benchmark-detail p{font-size:13px}.benchmark-summary .benchmark-detail li,.evidence-metrics li{font-size:13px;color:var(--mut)}.benchmark-summary .benchmark-detail h3{margin-top:24px}
.benchmark-summary code,.evidence-metrics code{white-space:normal;overflow-wrap:anywhere;font-size:11px;font-family:var(--mono,monospace);color:var(--mut)}.benchmark-summary .benchmark-empty{color:var(--mut);padding:12px 0}.benchmark-summary a{color:var(--fg);text-decoration:underline;text-underline-offset:3px}.benchmark-summary a:hover{color:var(--mut)}.benchmark-summary a:focus-visible,.benchmark-summary summary:focus-visible,.evidence-metrics summary:focus-visible{outline:2px solid var(--run,#3b82f6);outline-offset:3px}
.benchmark-summary .scroll:focus-visible,.evidence-metrics .scroll:focus-visible{outline:2px solid var(--run,#3b82f6);outline-offset:3px}.benchmark-summary .benchmark-load-metrics{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}.benchmark-summary .benchmark-load-metrics>div{min-width:0}
@media(max-width:640px){.benchmark-summary .benchmark-outcomes{gap:12px;padding:16px 0}.benchmark-summary .benchmark-outcomes dt{font-size:11px}.benchmark-summary .benchmark-outcomes dd{font-size:22px}.benchmark-summary .benchmark-load-preview{grid-template-columns:1fr}.benchmark-summary .benchmark-failures>li{grid-template-columns:minmax(0,1fr);gap:8px}.benchmark-summary .benchmark-failures details{margin-top:0}.benchmark-summary .benchmark-detail,.evidence-metrics .evidence-detail{padding:12px}.benchmark-summary th,.evidence-metrics th,.benchmark-summary td,.evidence-metrics td{padding-left:10px;padding-right:10px}.benchmark-summary h2{font-size:23px}.benchmark-summary summary,.evidence-metrics summary{padding:12px}.benchmark-summary .benchmark-section-heading{align-items:flex-start}.benchmark-summary .benchmark-objective{margin:24px 0}}
.benchmark-summary .benchmark-diagnostic{white-space:pre-wrap;overflow-wrap:anywhere;font:11px/1.6 var(--mono,monospace);color:var(--mut)}
@media(max-width:640px){
.benchmark-view-loads>.scroll>table,.benchmark-view-tests>.scroll>table,.benchmark-card-table>.scroll>table{display:block;min-width:0}
.benchmark-view-loads>.scroll>table>thead,.benchmark-view-tests>.scroll>table>thead,.benchmark-card-table>.scroll>table>thead{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
.benchmark-view-loads>.scroll>table>tbody,.benchmark-view-tests>.scroll>table>tbody,.benchmark-card-table>.scroll>table>tbody{display:block}
.benchmark-view-loads>.scroll>table>tbody>tr,.benchmark-view-tests>.scroll>table>tbody>tr,.benchmark-card-table>.scroll>table>tbody>tr{display:grid;gap:16px;padding:20px 0;border-bottom:1px solid var(--line);grid-template-columns:repeat(2,minmax(0,1fr))}
.benchmark-view-tests>.scroll>table>tbody>tr,.benchmark-card-table>.scroll>table>tbody>tr{grid-template-columns:repeat(3,minmax(0,1fr))}
.benchmark-view-loads>.scroll>table>tbody>tr>td:nth-child(n),.benchmark-view-tests>.scroll>table>tbody>tr>td:nth-child(n),.benchmark-card-table>.scroll>table>tbody>tr>td:nth-child(n){display:block;min-width:0;max-width:none;padding:0;border:0}
.benchmark-view-loads>.scroll>table>tbody>tr>td::before,.benchmark-view-tests>.scroll>table>tbody>tr>td::before,.benchmark-card-table>.scroll>table>tbody>tr>td::before{content:attr(data-label);display:block;font-size:11px;color:var(--mut);margin-bottom:5px}
.benchmark-view-loads>.scroll>table>tbody>tr>td:first-child,.benchmark-view-tests>.scroll>table>tbody>tr>td:first-child,.benchmark-card-table>.scroll>table>tbody>tr>td:first-child{grid-column:1/-1}
.benchmark-view-loads>.scroll>table>tbody>tr>td:first-child::before,.benchmark-view-tests>.scroll>table>tbody>tr>td:first-child::before,.benchmark-card-table>.scroll>table>tbody>tr>td:first-child::before{display:none}
.benchmark-view-loads>.scroll>table>tbody>tr>td:nth-child(3){grid-column:1/-1;grid-row:2}
.benchmark-view-loads>.scroll>table>tbody>tr>td:nth-child(2){grid-column:1;grid-row:3}
.benchmark-view-loads>.scroll>table>tbody>tr>td:nth-child(4){grid-column:2;grid-row:3}
.benchmark-view-loads>.scroll>table>tbody>tr>td:nth-child(5){grid-column:1/-1;grid-row:4}
.benchmark-view-loads>.scroll>table>tbody>tr>td:nth-child(3) .benchmark-inline-counts{grid-template-columns:repeat(4,minmax(0,1fr))}
.benchmark-blocker-table>.scroll>table>tbody>tr{grid-template-columns:minmax(0,1fr) auto}
.benchmark-blocker-table>.scroll>table>tbody>tr>td:first-child{grid-column:1;grid-row:1}
.benchmark-blocker-table>.scroll>table>tbody>tr>td:nth-child(2){grid-column:2;grid-row:1;white-space:nowrap}
.benchmark-blocker-table>.scroll>table>tbody>tr>td:nth-child(3){grid-column:1/-1;grid-row:2;color:var(--mut)}
.benchmark-blocker-table>.scroll>table>tbody>tr>td::before{display:none}
}
.benchmark-summary .benchmark-tests-verdict{display:flex;align-items:baseline;flex-wrap:wrap;gap:6px 20px;margin:16px 0 4px;padding:12px 0;border-block:1px solid var(--line);font-size:13px}
.benchmark-tests-label{color:var(--mut)}.benchmark-tests-verdict strong{font-weight:500}.benchmark-tests-verdict>span:last-child{color:var(--mut)}
.benchmark-feature-head,.benchmark-summary .benchmark-feature>summary{display:grid;grid-template-columns:250px minmax(0,1fr) 230px 12px;gap:20px;align-items:center}
.benchmark-feature-head{padding:8px 0;font-size:11px;color:var(--mut)}
.benchmark-summary details.benchmark-feature{margin:0;border:0;border-bottom:1px solid var(--line);border-radius:0}
.benchmark-summary .benchmark-feature>summary{padding:10px 0;color:var(--fg);font-size:13px}
.benchmark-summary .benchmark-feature>summary::after{margin:0;justify-self:end}
.benchmark-feature-name strong,.benchmark-feature-result strong{font-weight:500}
.benchmark-feature-name small,.benchmark-feature-result small{display:block;margin-top:3px;color:var(--mut);font-size:11px;line-height:1.5}
.benchmark-feature-goal{color:var(--mut)}.benchmark-feature-result{font-size:12px}
.benchmark-feature-tests{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:24px;padding:14px 0 18px}
.benchmark-summary .benchmark-feature-tests h3{font-size:12px;font-weight:500;margin:0 0 6px}
.benchmark-test-link{display:flex;width:100%;align-items:baseline;justify-content:space-between;gap:12px;border:0;border-bottom:1px solid var(--line);border-radius:0;background:transparent;color:var(--fg);font:12px/1.5 var(--mono);text-align:left;padding:8px 0;cursor:pointer}
.benchmark-test-link>span:last-child{color:var(--mut)}.benchmark-test-link:hover{color:var(--accent)}.benchmark-test-link:focus-visible{outline:1px solid var(--accent);outline-offset:2px}
@media(max-width:1100px){.benchmark-feature-head,.benchmark-summary .benchmark-feature>summary{grid-template-columns:200px minmax(0,1fr) 180px 12px;gap:14px}}
@media(max-width:800px){.benchmark-feature-head{display:none}.benchmark-summary .benchmark-feature>summary{grid-template-columns:minmax(0,1fr) minmax(120px,.7fr) 12px;gap:8px 14px}.benchmark-feature-name{grid-column:1}.benchmark-feature-goal{grid-column:1/3;grid-row:2;font-size:12px}.benchmark-feature-result{grid-column:2;grid-row:1}.benchmark-summary .benchmark-feature>summary::after{grid-column:3;grid-row:1}.benchmark-feature-tests{grid-template-columns:1fr;gap:18px}}
</style>"""
    return panel_shell.inject(html.replace("</head>", style + "<script>" + SCRIPT + "</script></head>", 1))
