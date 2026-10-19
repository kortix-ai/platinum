"""One evidence renderer for the overview and detailed Load Lab run page."""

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
 function loadMetricPreview(load){
  const metrics=list(load.metrics).map(object).filter(m=>numeric(m.value)).slice(0,2);
  if(!metrics.length)return '<p class=benchmark-note>Measurements unavailable</p>';
  return '<dl class=benchmark-load-metrics>'+metrics.map(m=>'<div><dt>'+esc(typeof m.name==='string'?m.name:statusLabel(m.id))+'</dt><dd>'+num(m.value)+(numeric(m.value)&&typeof m.unit==='string'?' '+esc(m.unit):'')+'</dd></div>').join('')+'</dl>';
 }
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
 function loadTable(b,options,preview=false){
  const loads=benchmarkLoads(b);
  if(!loads.length)return '<p class=benchmark-empty>Required load conditions unavailable. Missing evidence is not a completed run or a pass.</p>';
  if(preview)return '<ul class=benchmark-load-preview>'+loads.map(l=>'<li><span>'+esc(typeof l.name==='string'?l.name:statusLabel(l.id))+'</span><span>'+outcome(loadVerdict(l))+'<small>'+esc(statusLabel(l.state))+(l.provisional===true?' · provisional':'')+'</small></span></li>').join('')+'</ul>';
  return table(['Required load condition','Latest attempt','Case outcomes · this load only','Comparison gate','Run and measurements'],loads.map((l,index)=>{
   const id=typeof l.id==='string'?l.id:String(index);
   const localCounts='<dl class=benchmark-inline-counts><div><dt>Executed</dt><dd>'+count(l.executed_cases)+'</dd></div><div><dt>Local pass</dt><dd>'+count(l.passed_cases)+'</dd></div><div><dt>Failed</dt><dd>'+count(l.failed_cases)+'</dd></div><div><dt>Unproven</dt><dd>'+count(l.unproven_cases)+'</dd></div></dl>'+(l.provisional===true?'<p>Provisional live progress; final per-case ledger is pending.</p>':'');
   const sourceRows=recordedFields({source:l.source,cleanup:l.cleanup});
   const detail='<h3>Execution and cleanup blockers</h3>'+caseBlockers(l.case_blockers)+loadMetrics(l)+disclosure('load-source-'+id,'Recorded source, identity and cleanup',table(['Recorded field','Value'],sourceRows));
   return ['<strong>'+esc(typeof l.name==='string'?l.name:statusLabel(l.id))+'</strong>'+(typeof l.description==='string'?'<p>'+esc(l.description)+'</p>':''),
    esc(statusLabel(l.state))+'<p>Saved run verdict: '+esc(typeof l.verdict==='string'?l.verdict:'unavailable')+'</p>',localCounts,
    outcome(loadVerdict(l))+'<p>'+esc(typeof l.reason==='string'?l.reason:'Qualification reason unavailable.')+'</p><small>'+(l.qualified===true?'Backend-qualified':l.qualified===false?'Not qualified':'Qualification unavailable')+'</small>',
    runLink(l.run_id,options,'Open run')+loadMetricPreview(l)+disclosure('load-'+id,'Metric definitions, windows and scope',detail)];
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
  return '<section class=benchmark-objective aria-label="Gated benchmark score"><h3>Speed score <span class="benchmark-score '+(eligible?'benchmark-pass':'')+'">'+(eligible?esc(String(o.metric))+'×':'null · blocked')+'</span></h3>'+
   '<p>'+(eligible?'Eligible descriptive comparison, not a statistically certified WIN.':esc(reason))+'</p>'+
   '<p class=benchmark-note>Worst-load W1 journey p95: candidate ÷ reference, in ×; lower is better. Uses each pinned run’s scored window, then the worst of eight required load ratios. Both arms need 100% correctness, valid identity and cleanup; missing, skipped, errored or failed evidence blocks the score.</p></section>';
 }
 function provenance(b,options){
  const c=object(b.coverage),o=object(b.optimization),baseline=object(b.baseline),cases=object(b.case_set),space=object(b.load_space),decision=object(b.decision);
  const observed=key=>c.available===true?count(c[key]):'unavailable';
  return disclosure('baseline-refs','Definitions, provenance and limitations',
   '<h3>Definitions are not completed work</h3>'+
   table(['Definition / observation','Recorded count'],[...(options.view==='loads'?[]:[['Load configuration definitions',count(space.planned_payloads)]]),['Native consumed-input variations',count(c.defined_cases??cases.required_cases)],['Required loads',count(c.required_loads??(list(decision.required_load_ids).length||null))],['Required case/load observations',count(c.required_observations)],['Executed case/load observations',observed('executed_observations')],['Passed case/load observations',observed('passed_observations')]])+
   '<p>Cases are unique across the cohort; case/load observations count the same case separately in each load. Local passes do not become all-load case passes.</p>'+
   '<h3>Recorded identities</h3><p>Baseline: '+esc(typeof baseline.name==='string'?baseline.name:'unavailable')+'</p><p>'+esc(typeof baseline.description==='string'?baseline.description:'Baseline description unavailable.')+'</p>'+
   (typeof options.sourceLabel==='string'?'<p>Evidence source: '+esc(options.sourceLabel)+'</p>':'')+
   '<p>Catalog SHA256: <code>'+esc(text(b.catalog_sha256))+'</code></p><p>Case bank: <code>'+esc(text(cases.id))+'</code> · <code>'+esc(text(cases.case_set_sha256))+'</code></p>'+
   '<p>Cohort: <code>'+esc(text(c.cohort_id))+'</code> · decision: <code>'+esc(text(o.decision_id))+'</code> · backend verdict: '+esc(text(o.verdict))+'</p>'+
   '<p>Evidence file updated: '+stamp(c.updated_at)+' (file update, not system-under-test capture time).</p>'+
   '<p>'+esc(typeof c.scope==='string'?c.scope:'Coverage scope unavailable.')+' '+esc(typeof o.scope==='string'?o.scope:'Optimization scope unavailable.')+'</p>'+
   '<p>Exact recorded runs: '+(list(c.run_ids).length?list(c.run_ids).map(id=>runLink(id,options)).join(', '):'unavailable')+'</p>'+
   '<p>Historical receipts and Production smoke do not certify this bank. Native evidence does not certify every feature or prove post-load recovery.</p>'+refs(baseline)+notes(baseline.limitations)+notes(b.limitations));
 }
 function renderBenchmark(value,options={}){
  const b=object(value),c=object(b.coverage),view=['overview','tests','loads'].includes(options.view)?options.view:'overview';
  if(b.schema_version!==1||!Object.keys(object(b.baseline)).length)return '<section class="benchmark-summary benchmark-view-'+view+'" aria-label="Benchmark evidence"><h2>Benchmark evidence unavailable</h2><p>Missing data is not zero or a pass. Historical receipts and Production smoke cannot certify this case bank.</p><p class=benchmark-note>Speed score: <strong>null · blocked</strong>. Required correctness and pinned evidence have not been established.</p></section>';
  const available=c.available===true,observed=key=>available?count(c[key]):'unavailable';
  const eligible=eligibleObjective(b);
  let html='<section class="benchmark-summary benchmark-view-'+view+'" aria-label="Benchmark evidence">';
  if(view==='overview'){
   const knownFailures=(numeric(c.failed_cases)&&c.failed_cases>0)||list(b.failures).some(f=>typeof object(f).run_id==='string')||benchmarkLoads(b).some(l=>numeric(l.failed_cases)&&l.failed_cases>0);
   const title=knownFailures?(available?'Correctness is blocking the score':'Failures recorded; exact case totals are pending'):!available?'Correctness evidence is unavailable':eligible?'Correctness cleared. A speed comparison is available.':'The benchmark is not yet proven';
   html+='<header class=benchmark-intro><p class=benchmark-eyebrow>Latest recorded benchmark cohort</p><h2>'+title+'</h2><p>First prove the same cases under every required load. Only then compare candidate and reference speed.</p></header>'+
    '<dl class=benchmark-outcomes><div class=benchmark-fail><dt>Failed cases</dt><dd>'+observed('failed_cases')+'</dd></div><div><dt>Passed · all 8 loads</dt><dd>'+observed('passed_cases')+'</dd></div><div><dt>Still unproven</dt><dd>'+observed('unproven_cases')+'</dd></div></dl>'+
    '<p class=benchmark-note>'+observed('executed_cases')+' unique cases executed'+(numeric(c.defined_cases)?' of '+count(c.defined_cases)+' defined':'')+'. A local pass in one load is not a case pass; unexecuted, skipped and incomplete evidence stays unproven.</p>'+
    caseBlockerDetails(b)+'<section class=benchmark-block><h3>What is blocking confidence</h3>'+failures(b,options)+'</section>'+
    '<section class=benchmark-block><div class=benchmark-section-heading><h3>Required load coverage</h3><a href="/loadlab'+(typeof options.sourceId==='string'?'?source='+esc(encodeURIComponent(options.sourceId)):'')+'">Explore loads →</a></div>'+loadTable(b,options,true)+'<p class=benchmark-note>Attempt state is not a correctness verdict. All eight conditions are required; a stopped or failed attempt never silently falls back to a previous green run.</p></section>'+objective(b);
  }else if(view==='tests'){
   html+='<h2 class=benchmark-section-title>Oracle families</h2>'+oracleFamilies(b)+caseBlockerDetails(b,true)+
    '<section class=benchmark-block><h3>Observed failures</h3>'+failures(b,options)+'</section>'+featureCatalog(b)+objective(b);
  }else{
   html+='<h2 class=benchmark-section-title>Eight required conditions</h2><p class=benchmark-note>Configuration library: <strong>'+count(object(b.load_space).planned_payloads)+'</strong> definitions, not executed runs.</p>'+loadTable(b,options)+
    '<p class=benchmark-note>Local outcomes apply only to that load. A unique case passes only across all eight required loads; failed, missing or unqualified evidence blocks the score.</p>'+objective(b);
  }
  return html+provenance(b,options)+'</section>';
 }
 const benchmarkMounts=new WeakMap();
 function mountBenchmark(host,value,options={}){
  if(!host)return;
  const active=document.activeElement;
  if(host.contains(active)&&active.matches('input,textarea,select,[contenteditable="true"]'))return;
  const html=renderBenchmark(value,options);
  if(benchmarkMounts.get(host)===html)return;
  const opened=new Set([...host.querySelectorAll('details[open][data-benchmark-key]')].map(x=>x.dataset.benchmarkKey));
  const focused=host.contains(active)?active.closest('details[data-benchmark-key]')?.dataset.benchmarkKey:null;
  const focusedHref=host.contains(active)&&active.tagName==='A'?active.getAttribute('href'):null;
  const oldScrolls=[...host.querySelectorAll('.scroll')],scrollOffsets=oldScrolls.map(x=>[x.scrollLeft,x.scrollTop]),focusedScroll=oldScrolls.indexOf(active);
  host.innerHTML=html;
  host.querySelectorAll('details[data-benchmark-key]').forEach(x=>{
   x.open=opened.has(x.dataset.benchmarkKey);
   if(!focusedHref&&focused===x.dataset.benchmarkKey)x.querySelector('summary')?.focus({preventScroll:true});
  });
  if(focusedHref)[...host.querySelectorAll('a[href]')].find(x=>x.getAttribute('href')===focusedHref)?.focus({preventScroll:true});
  host.querySelectorAll('.scroll').forEach((x,index)=>{
   if(scrollOffsets[index]){x.scrollLeft=scrollOffsets[index][0];x.scrollTop=scrollOffsets[index][1];}
   if(index===focusedScroll)x.focus({preventScroll:true});
  });
  benchmarkMounts.set(host,html);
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
.benchmark-summary .benchmark-verdict{font-size:12px;font-weight:500;letter-spacing:.025em;white-space:normal}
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
</style>"""
    return html.replace("</head>", style + "<script>" + SCRIPT + "</script></head>", 1)
