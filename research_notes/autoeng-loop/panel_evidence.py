"""One evidence renderer for the overview and detailed Load Lab run page."""

SCRIPT = r"""
const BenchEvidence=(()=>{
 const esc=x=>String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 const numeric=x=>typeof x==='number'&&Number.isFinite(x);
 const num=x=>numeric(x)?x.toLocaleString(undefined,{maximumFractionDigits:3}):'unavailable';
 const ms=x=>numeric(x)?num(x)+' ms':'unavailable';
 const name=x=>String(x).replace(/[_.]/g,' ');
 const table=(heads,rows)=>'<div class=scroll><table><thead><tr>'+heads.map(x=>'<th>'+esc(x)+'</th>').join('')+'</tr></thead><tbody>'+rows.map(r=>'<tr>'+r.map(x=>'<td>'+x+'</td>').join('')+'</tr>').join('')+'</tbody></table></div>';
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
 function renderBenchmark(value,options={}){
  const b=object(value),baseline=object(b.baseline),c=object(b.coverage),o=object(b.optimization),cases=object(b.case_set),space=object(b.load_space);
  const source=typeof options.sourceLabel==='string'?'<p class=meta>Evidence source: '+esc(options.sourceLabel)+'</p>':'';
  if(b.schema_version!==1||!Object.keys(baseline).length)return '<section class=benchmark-summary aria-label="Shared benchmark baseline"><h2>Shared benchmark baseline</h2>'+source+'<p>Benchmark coverage unavailable. Missing data is not zero or a pass; historical receipts and Production smoke do not certify this case bank.</p><p class=meta>Worst-load journey p95 ratio: <strong>null</strong> · blocked: benchmark evidence unavailable.</p></section>';
  const available=c.available===true,features=list(b.features),families=Object.entries(object(cases.families));
  const observed=key=>available?count(c[key]):'unavailable';
  const eligible=o.eligible===true&&o.verdict==='PASS'&&numeric(o.metric)&&o.metric>0;
  const metric=eligible?esc(String(o.metric))+'×':'null';
  const reason=typeof o.reason==='string'&&o.reason?o.reason:'No eligible PASS decision with a finite positive metric is recorded.';
  const cell=(label,value)=>'<div><dt>'+esc(label)+'</dt><dd>'+value+'</dd></div>';
  let html='<section class=benchmark-summary aria-label="Shared benchmark baseline"><h2>'+esc(typeof baseline.name==='string'?baseline.name:'Shared benchmark baseline')+'</h2>'+source+
   '<p>'+esc(typeof baseline.description==='string'?baseline.description:'One common baseline; feature entries add references without duplicating the native case bank.')+'</p>'+
   '<dl class=benchmark-counts>'+cell('Configuration definitions',count(space.planned_payloads))+cell('Native case definitions',count(c.defined_cases??cases.required_cases))+cell('Executed cases',observed('executed_cases'))+cell('Passed cases · all required loads',observed('passed_cases'))+cell('Failed cases',observed('failed_cases'))+cell('Unproven cases',observed('unproven_cases'))+'</dl>'+
   '<p class=meta>'+count(c.required_loads)+' fixed loads · '+count(c.required_observations)+' required case/load observations · executed '+observed('executed_observations')+', passed '+observed('passed_observations')+'. Definitions are not recorded runs.</p>'+
   '<p class=benchmark-objective><strong>Worst-load journey p95 ratio: '+metric+'</strong> · '+esc(text(o.verdict))+(eligible?' · eligible descriptive objective; lower is better. Not a statistically certified WIN.':' · blocked: '+esc(reason))+'</p>'+
   '<p class=meta>100% required correctness on both pinned arms. Failed or unproven evidence blocks optimization; latest attempt, never latest green.</p>';
  html+='<details data-benchmark-key=baseline-refs><summary>Baseline references and cohort evidence</summary><div class=benchmark-detail>'+refs(baseline)+
   '<p>Catalog SHA256: <code>'+esc(text(b.catalog_sha256))+'</code></p><p>Case bank: <code>'+esc(text(cases.id))+'</code> · <code>'+esc(text(cases.case_set_sha256))+'</code></p>'+
   '<p>Oracle families: '+(families.length?families.map(([id,n])=>esc(id)+': '+count(n)).join(' · '):'unavailable')+'</p>'+
   '<p>Cohort: <code>'+esc(text(c.cohort_id))+'</code> · decision: <code>'+esc(text(o.decision_id))+'</code></p>'+
   '<p>'+esc(typeof c.scope==='string'?c.scope:'Coverage scope unavailable.')+' '+esc(typeof o.scope==='string'?o.scope:'')+' Historical receipts never credit this bank; native-bank evidence is not full feature certification or Production smoke.</p>'+
   '<p>Exact recorded run IDs: '+(list(c.run_ids).length?list(c.run_ids).map(id=>{if(typeof id!=='string')return 'unavailable';if(!options.sourceId)return '<code>'+esc(id)+'</code>';const q=new URLSearchParams(location.search);q.set('source',options.sourceId);q.set('run',id);return '<a href="/loadlab?'+esc(q.toString())+'"><code>'+esc(id)+'</code></a>';}).join(', '):'unavailable')+'</p>'+
   notes(baseline.limitations)+notes(b.limitations)+'</div></details>';
  html+='<details data-benchmark-key=features><summary>Additive features · '+count(features.length)+' catalog entries · full certification unproven</summary><div class=benchmark-detail><p>Baseline applies once. Feature references are additive, not separate passing suites; native definitions below are slices of the shared bank, never counts to add to baseline.</p>'+
   features.map((raw,index)=>{const f=object(raw),fc=object(f.coverage),defined=f.case_definition_count??fc.defined;
    return '<details data-benchmark-key="feature-'+index+'"><summary>'+esc(typeof f.name==='string'?f.name:text(f.id))+' · '+count(defined)+' native case definitions</summary><div class=benchmark-detail><p>'+esc(typeof f.description==='string'?f.description:'Feature description unavailable.')+'</p>'+
     table(['Native definitions','Executed','Passed','Failed','Unproven'],[[count(defined),...['executed','passed','failed','unproven'].map(key=>available?count(fc[key]):'unavailable')]])+
     '<p>'+(defined===0?'Not covered by this native case bank; feature correctness remains unproven.':'Native-bank scope only. Other feature journeys, suites and surfaces remain unproven without their own actual receipts.')+'</p>'+refs(f)+notes(f.limitations)+'</div></details>';
   }).join('')+'</div></details></section>';
  return html;
 }
 function mountBenchmark(host,value,options={}){
  if(!host)return;
  const opened=new Set([...host.querySelectorAll('details[open][data-benchmark-key]')].map(x=>x.dataset.benchmarkKey));
  host.innerHTML=renderBenchmark(value,options);
  host.querySelectorAll('details[data-benchmark-key]').forEach(x=>{x.open=opened.has(x.dataset.benchmarkKey);});
 }
 function render(e,options={}){
  if(e?.version!==1)return '<div class=meta>Detailed measurement evidence unavailable for this instrument. Historical outcomes remain unchanged; missing measurements are not zero or passing results.</div>';
  const r=e.requests||{},f=e.file_verification||{},w=e.window||{},outcomes=r.outcomes||{};
  let html='<div class=evidence-metrics data-evidence-version="1"><h3>Measured work and measurement quality</h3>'+
   '<div class=meta>Window: '+esc(numeric(w.start)?new Date(w.start*1000).toISOString():'unavailable')+' → '+esc(numeric(w.end)?new Date(w.end*1000).toISOString():'unavailable')+' · '+num(w.duration_s)+' s · '+esc(w.selection||'unavailable')+'</div>';
  html+='<div class=meta>Scenario: '+esc(e.source?.scenario_id||'custom / legacy')+' · actual configuration '+esc(e.source?.configuration_signature||'unavailable')+' · '+(e.source?.customized===true?'customized, not the nominal preset':'nominal match not inferred without recorded identity')+' · observed product '+esc(e.source?.product_identity||'unavailable')+'</div>';
  html+='<div class=meta>Instrument SHA256: '+esc(e.source?.instrument_sha256||'unavailable')+' · baseline identity: '+esc(e.source?.baseline_identity||'unavailable')+'. Each receipt stands alone; incompatible runs are not pooled.</div>';
  const identity=e.source?.product_observation;
  html+='<div class=meta>Runtime stability: '+esc(identity?.stable===true?'matching before/after CP and host snapshots':identity?.stable===false?'CHANGED — comparison blocked':'unproven — comparison blocked')+'. '+esc(identity?.scope||'Legacy receipts have no host kernel, boot or running-agent identity proof.')+'</div>';
  html+=table(['Tracked completions/s','HTTP 2xx responses/s','Oracle-verified request goodput/s'],[[num(r.completed_per_s),num(r.response_2xx_per_s),num(r.correctness_goodput_per_s)]]);
  html+='<p class=meta>'+esc(r.scope||'Request sampling scope unavailable')+'. '+esc(r.correctness_goodput_unavailable_reason||'HTTP success alone does not prove correct work.')+'</p>';
  const attempts=r.attempts||{},attemptOutcomes=attempts.outcomes||{};
  html+=table(['Completion cohort','Observed','HTTP 2xx','Other 4xx','HTTP 429','HTTP 503','Other 5xx','Transport failures','Other outcomes'],[
   ['Logical calls',num(r.n),...['2xx','other4xx','429','503','other5xx','transport','other'].map(k=>num(outcomes[k]))],
   ['Transport invocations · '+esc(attempts.availability||'unavailable'),num(attempts.n),...['2xx','other4xx','429','503','other5xx','transport','other'].map(k=>num(attemptOutcomes[k]))]]);
  html+='<p class=meta>Transport invocations and logical calls are separate completion-window cohorts; their ratio is not a retry rate. '+esc(attempts.scope||'Earlier refusals are unavailable for this legacy instrument, not zero. A transport invocation is not a packet count or an internal redirect count.')+'</p>';
  const retries=r.retries||{},waits=retries.waits||{};
  html+='<details><summary>Retry decisions and measured waiting · '+esc(retries.availability||'unavailable')+'</summary>'+
   table(['Retry decisions','After 429','After 503','Completed waits','Measured wait overlap with window'],[[num(retries.decisions_n),num(retries.by_status?.['429']),num(retries.by_status?.['503']),num(waits.completed_n),ms(waits.overlap_actual_ms)]])+
   table(['Completed wait distribution','Samples','p50','p95','p99','Maximum'],[distRow('Requested sleep',waits.requested_ms),distRow('Actual monotonic sleep',waits.actual_ms)])+
   '<p class=meta>'+esc(retries.scope||'Retry decisions unavailable.')+' '+esc(waits.scope||'Measured sleep unavailable; wall minus last attempt is not pure backoff.')+'</p></details>';
  const latency=r.latency||{};
  html+=table(['User wall latency','Samples','p50','p95','p99','Maximum'],['all','success','failed'].map(k=>distRow(({all:'All outcomes',success:'HTTP 2xx only',failed:'Non-2xx outcomes'})[k],latency[k]?.wall_ms)));
  html+='<p class=meta>Tail estimates marked sparse have fewer than 20 samples for p95 or 100 for p99. This is order-statistic resolution, not a confidence interval or an SLA proof. Failed responses remain in the all-outcome distribution.</p>';
  if(f.availability==='observed'){
   const totals=f.totals||{};
   html+='<h3>Independent file-oracle evidence</h3>'+table(['Recorded comparison counter','Count'],Object.entries(totals).map(([k,v])=>[esc(counterNames[k]||name(k)),num(v)]));
   html+='<p class=meta>'+esc(f.scope||'')+' · Checkpoints per observation second: '+num(f.verified_checkpoints_per_s)+' · logical comparison bytes/s: '+num(f.verified_logical_bytes_per_s)+' · denominator '+num(f.denominator_s)+' s. Repeated reads are logical comparison bytes, not unique persisted bytes or a completed-lifecycle count.</p>';
   if('atomic_valid_reads' in totals)html+='<p class=meta>Checkpoint byte/read counters exclude the separately counted concurrent atomic A/B observations. Neither counter is total wire throughput.</p>';
   const checks=Object.entries(f.by_check||{});
   if(checks.length)html+='<h3>File-journey outcomes</h3>'+table(['Preservation journey','Observations','Pass','Fail','Skip','Error'],checks.map(([id,v])=>[esc(options.checkName?.(id)||name(id)),num(v.observations),...['pass','fail','skip','error'].map(k=>v.outcomes&&typeof v.outcomes==='object'?num(v.outcomes[k]??0):'unavailable')]))+'<p class=meta>A journey can fail before a later checkpoint, for example when a fork or clone is refused. Zero byte mismatches do not mean that every lifecycle completed successfully.</p>';
  }else html+='<p class=meta>File verification counters unavailable: no recorded independent file-oracle observations. No file durability is inferred from HTTP success.</p>';
  const configured=e.generators?.configured||[],recorded=e.generators?.recorded||{};
  if(configured.length){
   html+='<h3>Configured versus achieved load</h3>'+table(['Load condition','Configured level','Nominal offered/s','Observed arrivals/s','Sent/s','Completed in cohort window/s','Harness share'],configured.map(g=>{const v=recorded[g.gen]||{};return [esc(options.generatorName?.(g.gen)||name(g.gen))+' <span class=cid>'+esc(g.gen)+'</span>',numeric(g.rate_x)?num(g.rate_x)+'× nominal rate':numeric(g.intensity)?num(g.intensity)+' intensity':'unavailable',num(v.offered_per_s),num(v.achieved_offered_per_s),num(v.sent_per_s),num(v.completed_per_s),num(v.harness_share)];}));
   html+='<p class=meta>Open-loop rates use the generator’s own scored arrival cohort, not the engine completion window. Harness share includes warmup; harness count, when recorded, describes the scored cohort. Closed-loop generators have no independently scheduled offered request rate.</p>';
   if(options.detailed)html+=table(['Load condition','Mode','Status','Completed rounds','Recorded operations','Offered cohort seconds','Scored harness arrivals'],configured.map(g=>{const v=recorded[g.gen]||{};return [esc(options.generatorName?.(g.gen)||name(g.gen)),esc(name(v.kind||'unavailable')),esc(v.status||'unavailable'),num(v.rounds),num(v.operations),num(v.offered_span_s),num(v.harness_n)];}));
  }
  const fileLoads=Object.entries(recorded).filter(([,v])=>v.file_transfers);
  if(fileLoads.length)html+='<h3>Verified file-pressure payload · generator lifetime</h3>'+table(['Load condition','Verified roundtrips','Upload payload bytes','Download payload bytes'],fileLoads.map(([id,v])=>[esc(options.generatorName?.(id)||name(id)),num(v.file_transfers.verified_file_roundtrips),num(v.file_transfers.verified_upload_payload_bytes),num(v.file_transfers.verified_download_payload_bytes)]))+'<p class=meta>'+esc(fileLoads[0][1].file_transfers.scope)+'</p>';
  const wfs=Object.entries(e.workflows||{});
  if(wfs.length){
   html+='<h3>User workflow repetitions</h3>'+table(['Workflow','Observed / required','Recorded grades','Missing','Pass','Fail','Skip','Error','Unknown'],wfs.map(([id,v])=>[esc(options.workflowName?.(id)||name(id))+' <span class=cid>'+esc(id)+'</span>',num(v.observed_repetitions)+' / '+num(v.required_repetitions),grades(v),num(v.missing_repetitions),...['pass','fail','skip','error','unknown'].map(k=>num(v.outcomes?.[k]))]));
   html+='<p class=meta>Observed repetitions are not automatically successful journeys. Missing, skipped and failed repetitions remain visible. No whole-workflow correctness goodput is inferred without a recorded whole-workflow oracle.</p>';
  }
  if(options.detailed){
   const ops=Object.entries(r.by_operation||{});
   if(ops.length)html+='<h3>Per-operation latency and client waiting</h3>'+table(['Operation','Samples','All p95','All p99','Failed p95','Last-attempt p95','Earlier attempts / client wait p95'],ops.map(([id,v])=>[esc(options.operationName?.(id)||name(id)),num(v.n),tail(v.latency?.all?.wall_ms,95),tail(v.latency?.all?.wall_ms,99),tail(v.latency?.failed?.wall_ms,95),tail(v.latency?.all?.last_attempt_ms,95),tail(v.latency?.all?.client_wait_ms,95)]))+'<p class=meta>'+esc(r.timing_scope||'Client wait is total wall time minus the last attempt: earlier attempts, backoff and overhead, not pure server or backoff time.')+'</p>';
   const steps=wfs.flatMap(([id,v])=>Object.entries(v.steps||{}).map(([step,d])=>distRow((options.workflowName?.(id)||name(id))+' · '+name(step),d.all).concat(num(d.failed?.n))));
   if(steps.length)html+='<h3>Measured workflow step latency</h3>'+table(['Workflow / step','Samples','p50','p95','p99','Maximum','Failed observations'],steps)+'<p class=meta>These distributions describe repetition-level step observations, sometimes per-repetition timing medians, not pooled underlying request latencies. They include recorded drain after the running window. A completed step does not prove that its whole workflow passed.</p>';
  }
  const recovery=e.recovery;
  html+='<h3>Recovery after pressure stops · separate evidence</h3>';
  if(!recovery||!recovery.requested_s){
   html+='<p class=meta>Not measured by this run. Stress success does not prove post-load recovery.</p>';
  }else{
   html+='<p class=meta>Requested '+num(recovery.requested_s)+' s · evidence '+esc(recovery.availability||'unavailable')+' · <strong>'+esc(recovery.verdict||'UNPROVEN')+'</strong> · generator shutdown '+(recovery.shutdown_verified===true?'verified':'NOT verified')+'. Recovery success cannot erase a stress failure; observations are not pooled with stress.</p>';
   html+='<p class=meta>Recovery window: '+esc(numeric(recovery.window?.[0])?new Date(recovery.window[0]*1000).toISOString():'unavailable')+' → '+esc(numeric(recovery.window?.[1])?new Date(recovery.window[1]*1000).toISOString():'unavailable')+'</p>';
   if(recovery.verdict_reasons?.length)html+='<ul>'+recovery.verdict_reasons.map(x=>'<li>'+esc(x.detail||x.code||x)+'</li>').join('')+'</ul>';
   const checks=Object.entries(recovery.checks||{});
   if(checks.length)html+=table(['Fresh post-load check','Pass','Fail','Skip','Error'],checks.map(([id,v])=>[esc(options.checkName?.(id)||name(id)),...['pass','fail','skip','error'].map(k=>num(v[k]))]));
   const workflows=Object.entries(recovery.workflows||{});
   if(workflows.length)html+=table(['Post-load workflow','Observed / required','Recorded grades','Missing','Pass','Fail','Skip','Error','Unknown'],workflows.map(([id,v])=>[esc(options.workflowName?.(id)||name(id)),num(v.observed_repetitions)+' / '+num(v.required_repetitions),grades(v),num(v.missing_repetitions),...['pass','fail','skip','error','unknown'].map(k=>num(v.outcomes?.[k]))]));
   const files=recovery.file_verification;
   if(files?.availability==='observed')html+=table(['Post-load file-oracle counter','Count'],Object.entries(files.totals||{}).map(([k,v])=>[esc(counterNames[k]||name(k)),num(v)]));
   html+='<p class=meta>First observed success of every selected correctness check: '+num(recovery.first_observed_full_check_success_delay_s)+' s after verified pressure shutdown. '+esc(recovery.full_check_success_scope||'Unavailable is not zero and not proof of system-wide recovery.')+'</p>';
  }
  return html+'</div>';
 }
 return {render,renderBenchmark,mountBenchmark};
})();
"""


def inject(html):
    style = """<style>
.benchmark-summary{min-width:0;overflow-wrap:anywhere}.benchmark-summary h2{font-size:15px;margin:0}.benchmark-summary p{font-size:12px;line-height:1.55;margin:8px 0;color:var(--mut)}.benchmark-summary .meta{color:var(--dim)}.benchmark-counts{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:12px 20px;margin:16px 0}.benchmark-counts div{min-width:0}.benchmark-counts dt{font-size:12px;color:var(--mut)}.benchmark-counts dd{font-size:20px;font-weight:600;margin:2px 0 0}.benchmark-summary .benchmark-objective{color:var(--fg)}.benchmark-detail{padding:4px 16px 12px;min-width:0}.benchmark-summary code{white-space:normal;overflow-wrap:anywhere}.benchmark-summary .scroll{max-width:100%;overflow-x:auto}.benchmark-summary summary{overflow-wrap:anywhere}.benchmark-summary details{min-width:0}.benchmark-summary li{font-size:12px;color:var(--mut)}.evidence-metrics{min-width:0;overflow-wrap:anywhere}.evidence-metrics .scroll{max-width:100%;overflow-x:auto}
</style>"""
    return html.replace("</head>", style + "<script>" + SCRIPT + "</script></head>", 1)
