"""Shared, dependency-free terminal timelines for recorded panel telemetry."""

_STYLE = r"""<style id="bench-terminal-charts">
.terminal-chart{position:relative;min-width:0;background:#000;border:1px solid #27272a;border-radius:0;padding:12px 12px 8px;color:#fafafa;font:14px/1.5 IoskeleyMono,"Ioskeley Mono",ui-monospace,SFMono-Regular,Menlo,monospace;font-variant-numeric:tabular-nums;box-sizing:border-box}
.terminal-chart .tc-title{display:flex;justify-content:space-between;align-items:baseline;gap:8px;font-size:14px;font-weight:500}
.terminal-chart .tc-title>span:first-child{min-width:0;overflow-wrap:anywhere}
.terminal-chart .tc-title>.tc-sub{flex:none;max-width:50%;text-align:right}
.terminal-chart .tc-sub{color:#a1a1aa;font-weight:400}
.terminal-chart .tc-method{margin:0;padding:0;border:0;border-radius:0;background:none}
.terminal-chart .tc-method>summary{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:32px;padding:0;border:0;color:#a1a1aa;font-size:12px;cursor:pointer;list-style:none}
.terminal-chart .tc-method>summary::-webkit-details-marker{display:none}
.terminal-chart .tc-method>summary::after{content:none}
.terminal-chart .tc-method>summary:focus-visible{outline:1px solid #b0a2ba;outline-offset:2px}
.terminal-chart .tc-method .tc-help{color:#fafafa;font-size:14px}
.terminal-chart .tc-method-copy{padding:4px 0 8px;color:#a1a1aa;overflow-wrap:anywhere}
.terminal-chart .tc-method-copy p{margin:0 0 8px}
.terminal-chart .tc-method-copy p:last-child{margin-bottom:0}
.terminal-chart .tc-legend{display:flex;flex-wrap:wrap;gap:2px 12px;color:#a1a1aa;margin:0 0 6px}
.terminal-chart .tc-legend span{display:inline-flex;align-items:center;gap:6px;min-width:0;overflow-wrap:anywhere}
.terminal-chart .tc-legend b{color:#fafafa;font-weight:500;overflow-wrap:anywhere}
.terminal-chart .tc-key{display:inline-block;width:10px;height:0;border-top:1px solid;flex:none}
.terminal-chart .tc-key.tc-dash{border-top-style:dashed}
.terminal-chart svg{display:block;width:100%;overflow:hidden;font-family:inherit}
.terminal-chart .tc-tip{position:absolute;pointer-events:none;background:#000;border:1px solid #3f3f46;border-radius:0;padding:6px 8px;font-size:12px;z-index:5;max-width:calc(100% - 8px);overflow-wrap:anywhere;display:none}
.terminal-chart .tc-tip .tc-value{font-weight:600;color:#fafafa}
.terminal-chart .tc-tip .tc-key{vertical-align:middle;margin-right:6px}
.terminal-chart .tc-empty{color:#a1a1aa;padding:24px 8px;text-align:center}
</style>"""

_SCRIPT = r"""<script id="bench-terminal-charts-script">
const BenchCharts=(()=>{
  const states=new WeakMap();
  const esc=v=>String(v==null?'':v).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const finite=v=>typeof v==='number'&&Number.isFinite(v);
  const fmtT=t=>new Date(t*1000).toISOString().slice(11,19);
  const niceMax=v=>{if(!(v>0))return 1;const p=10**Math.floor(Math.log10(v));for(const m of [1,2,2.5,5,10])if(v<=m*p)return m*p;return 10*p;};
  function normalize(o){
    const series=(o.series||[]).map(sr=>({name:String(sr.name||''),color:sr.color||'#b0a2ba',dash:!!sr.dash,pts:(sr.pts||[]).filter(p=>Array.isArray(p)&&finite(p[0])&&Math.abs(p[0])<=8640000000000).map(p=>[p[0],finite(p[1])?p[1]:null])}));
    let first=null,last=null;
    for(const sr of series)for(const [t] of sr.pts){if(first==null||t<first)first=t;if(last==null||t>last)last=t;}
    const t0=finite(o.t0)?o.t0:(first??0),end=finite(o.t1)?o.t1:(last??t0);
    return {...o,series,t0,t1:Math.max(end,t0+10),legend:o.legend==='now'?'now':'peak',n:finite(o.n)?Math.max(1,Math.floor(o.n)):160};
  }
  // Missing samples and real zeroes survive bucketing; gaps must never become interpolated health.
  function bucket(pts,t0,t1,n,agg,gap){
    if(pts.length<=n*1.25)return {pts,reduced:false};
    const width=(t1-t0)/n,out=[];let index=null,count=0,ts=0,value=0,previous=null;
    const flush=()=>{if(count)out.push([ts/count,value]);count=0;ts=0;value=0;};
    for(const [t,v] of pts){
      const next=Math.floor((t-t0)/width);
      if(v==null||v===0){flush();out.push([t,v]);index=null;previous=t;continue;}
      if(next!==index||(previous!=null&&t-previous>gap))flush();
      index=next;ts+=t;count++;
      value=count===1?v:agg==='max'?Math.max(value,v):value+(v-value)/count;
      previous=t;
    }
    flush();return {pts:out,reduced:out.length<pts.length};
  }
  function recordedValue(sr,mode){
    if(mode==='now')return sr.pts.length?sr.pts[sr.pts.length-1][1]:null;
    let peak=null;for(const [,v] of sr.pts)if(v!=null&&(peak==null||v>peak))peak=v;return peak;
  }
  function replaceChart(el,state,html){
    const method=el.querySelector('.tc-method'),focused=method?.querySelector('summary')===document.activeElement;
    if(method)state.methodOpen=method.open;
    el.innerHTML=html;
    const next=el.querySelector('.tc-method');if(next){next.open=!!state.methodOpen;if(focused)next.querySelector('summary').focus({preventScroll:true});}
  }
  function render(el,state){
    const o=state.o,W=Math.max(120,el.clientWidth-24),H=finite(o.h)?Math.max(80,o.h):140,L=Math.min(56,W/3),R=12,T=12,B=24,iw=W-L-R,ih=H-T-B;
    state.width=el.clientWidth;
    const {t0,t1}=o,X=t=>L+(t-t0)/(t1-t0)*iw,gap=Math.max(5,2.5*(t1-t0)/o.n);
    const number=v=>v===0?'0':Math.abs(v)<1?String(+v.toPrecision(3)):Math.abs(v)>=1000?`${(v/1000).toFixed(Math.abs(v)>=10000?0:1)}k`:String(+v.toFixed(Math.abs(v)<10?2:1));
    const fv=v=>o.pct?number(v*100)+'%':number(v);
    const rawValue=v=>o.pct?String(v*100)+'%':String(v);
    const title=`<div class="tc-title"><span>${esc(o.title)}</span><span class="tc-sub">${esc(o.unit||'')}</span></div>`;
    const chrome=(reduced,hasNumbers,belowFloor)=>{
      const aggregation=o.agg==='max'?'maximum':'mean',key='chart-method:'+(o.methodKey||el.id||o.title);
      const indicator=[o.log?'log scale':'',hasNumbers?(reduced?(o.agg==='max'?'max':'mean')+' buckets':'raw samples'):'unavailable'].filter(Boolean).join(' · ');
      const method=[];
      if(o.cap)method.push(o.cap);
      method.push(reduced?`Display trace: time-bucket ${aggregation}, targeting ${o.n} display buckets across the recorded window. Legend and hover use raw recorded samples, not display-bucket values.`:`Display trace: raw recorded samples; no display bucketing is applied at this sample count. If reduction is needed, the display targets ${o.n} time buckets with the ${aggregation} of each bucket. Legend and hover always use raw recorded samples.`);
      method.push('Display-bucket mean is the arithmetic mean of the available samples in that bucket; maximum is their largest value. Missing samples, real zeroes and long gaps interrupt bucket groups and remain explicit.');
      method.push(o.legend==='now'?'Latest: the last raw recorded sample in each series; an unavailable last sample stays unavailable. Hover shows the nearest raw sample and its UTC timestamp.':'Peak: the highest available raw recorded value across each supplied series, not a display-bucket peak. Hover shows the nearest raw sample and its UTC timestamp.');
      method.push('Axes use compact rounded labels; legend and hover retain the recorded numeric value without rounding or k-abbreviation.');
      if(o.log)method.push(`Log scale: values below 1 ${o.unit||''} are shown at the floor${belowFloor?' (present in this recording)':''}; the actual recorded values remain in the legend and hover.`);
      method.push('Missing or unavailable samples remain gaps, not zeroes. Real zeroes are retained. Gaps between samples are not interpolated into evidence of health; these diagnostic traces do not establish a pass or an optimization win.');
      const events=(o.marks||[]).filter(m=>finite(m.t)&&m.t>=t0&&m.t<=t1);
      if(events.length)method.push('Event markers (UTC): '+events.map(m=>fmtT(m.t)+' · '+(m.label||'recorded event')).join('; ')+'.');
      return title+`<details class="tc-method" data-benchmark-key="${esc(key)}" data-disclosure="${esc(key)}"><summary aria-label="${esc('Chart method: '+o.title+' · '+indicator)}"><span>${esc(indicator)}</span><span class="tc-help" aria-hidden="true">[?]</span></summary><div class="tc-method-copy">${method.map(text=>`<p>${esc(text)}</p>`).join('')}</div></details>`;
    };
    let low=0,high=0,any=false,belowLogFloor=false;
    for(const sr of o.series)for(const [,v] of sr.pts)if(v!=null){any=true;low=Math.min(low,v);high=Math.max(high,v);if(v<1)belowLogFloor=true;}
    if(!any){state.chart=null;replaceChart(el,state,chrome(false,false,belowLogFloor)+'<div class="tc-empty">No recorded numbers available. Missing evidence is not zero.</div>');return;}
    const vmax=finite(o.max)&&o.max>0?o.max:niceMax(high),vmin=low<0?-niceMax(-low):0,lg=!!o.log,lo=lg?0:vmin,hi=lg?Math.log10(Math.max(10,vmax)):vmax;
    const Y=v=>{const y=lg?Math.log10(Math.max(1,v)):v;return T+ih-(Math.max(lo,Math.min(hi,y))-lo)/(hi-lo||1)*ih;};
    let ticks;
    if(lg){const d=[];for(let e=0;e<=Math.ceil(hi);e++)if(e<=hi+1e-9)d.push(10**e);ticks=d.length<=3?d:[d[0],d[Math.floor(d.length/2)],d[d.length-1]];}
    else ticks=[vmin,(vmin+vmax)/2,vmax];
    let reduced=false;
    const series=o.series.map(sr=>{const b=bucket(sr.pts,t0,t1,o.n,o.agg,gap);reduced=reduced||b.reduced;return {...sr,pts:b.pts};});
    let svg=`<svg viewBox="0 0 ${W} ${H}" height="${H}" preserveAspectRatio="none" role="img" aria-label="${esc(o.title+' · '+(o.unit||'')+' · recorded time series')}">`;
    svg+=`<path d="M${L},${T}V${T+ih}H${W-R}" fill="none" stroke="#52525b" stroke-width="1" shape-rendering="crispEdges"/>`;
    for(const v of ticks){const y=Y(v).toFixed(1);svg+=`<line x1="${L}" x2="${W-R}" y1="${y}" y2="${y}" stroke="#27272a" stroke-width="1" shape-rendering="crispEdges"/><text x="${L-8}" y="${+y+4}" fill="#a1a1aa" font-size="11" text-anchor="end">${fv(v)}</text>`;}
    for(let i=0;i<=2;i++){const t=t0+(t1-t0)*i/2;svg+=`<text x="${X(t).toFixed(1)}" y="${H-3}" fill="#a1a1aa" font-size="11" text-anchor="${i===0?'start':i===2?'end':'middle'}">${fmtT(t)}</text>`;}
    const markerLanes=[[],[],[]];
    for(const m of o.marks||[]){
      if(!finite(m.t)||m.t<t0||m.t>t1)continue;
      const x=X(m.t),raw=String(m.label||'recorded event'),limit=Math.max(1,Math.floor(iw/6)),label=raw.length>limit?raw.slice(0,limit-1)+'…':raw;
      const width=Math.min(iw,label.length*6),left=Math.max(L,Math.min(W-R-width,x>W/2?x-4-width:x+4)),end=left+width;
      const lane=markerLanes.findIndex(boxes=>boxes.every(([a,b])=>end+8<a||left>b+8));
      svg+=`<g class="tc-event"><title>${esc(raw+' · '+fmtT(m.t))}</title><line x1="${x}" x2="${x}" y1="${T}" y2="${T+ih}" stroke="#71717a" stroke-dasharray="2 3"/>`;
      if(o.markLabels!==false&&lane>=0){markerLanes[lane].push([left,end]);svg+=`<text class="tc-event-label" x="${left}" y="${T+10+lane*12}" fill="#a1a1aa" font-size="10">${esc(label)}</text>`;}
      svg+='</g>';
    }
    for(const sr of series){let d='',points='',prev=null;
      for(const [t,v] of sr.pts){if(v==null||t<t0||t>t1){prev=null;continue;}const x=X(t).toFixed(1),y=Y(v).toFixed(1);d+=prev==null||t-prev>gap?'M'+x+','+y:'H'+x+'V'+y;points+=`<rect x="${+x-1}" y="${+y-1}" width="2" height="2" fill="${esc(sr.color)}"/>`;prev=t;}
      svg+=`<path d="${d}" fill="none" stroke="${esc(sr.color)}" stroke-width="1" ${sr.dash?'stroke-dasharray="4 3"':''} stroke-linejoin="miter" stroke-linecap="butt" vector-effect="non-scaling-stroke"/>${points}`;
    }
    svg+=`<line class="tc-crosshair" x1="0" x2="0" y1="${T}" y2="${T+ih}" stroke="#71717a" style="display:none"/><rect x="${L}" y="${T}" width="${iw}" height="${ih}" fill="transparent"/></svg>`;
    const legend=`<div class="tc-legend"><span title="${o.legend==='now'?'Last raw recorded sample in each series':'Highest available raw recorded value in each series'}">${o.legend==='now'?'latest':'peak'}</span>${o.series.map(sr=>{const v=recordedValue(sr,o.legend);return `<span><i class="tc-key ${sr.dash?'tc-dash':''}" style="border-top-color:${esc(sr.color)}"></i>${esc(sr.name)} <b>${v==null?'—':esc(rawValue(v))}</b></span>`;}).join('')}</div>`;
    state.chart={series:o.series,X,t0,t1,L,iw,W,H,T,ih,fv:rawValue,gap};
    replaceChart(el,state,chrome(reduced,true,belowLogFloor)+legend+svg+'<div class="tc-tip"></div>');
  }
  function hide(el){const tip=el.querySelector('.tc-tip'),line=el.querySelector('.tc-crosshair');if(tip)tip.style.display='none';if(line)line.style.display='none';}
  function bindHover(el){
    el.addEventListener('pointermove',ev=>{
      const c=states.get(el)?.chart,svg=el.querySelector('svg'),tip=el.querySelector('.tc-tip');if(!c||!svg||!tip)return;
      const r=svg.getBoundingClientRect();if(!r.width||!r.height){hide(el);return;}const px=(ev.clientX-r.left)/r.width*c.W,py=(ev.clientY-r.top)/r.height*c.H;if(px<c.L||px>c.L+c.iw||py<c.T||py>c.T+c.ih){hide(el);return;}
      const t=c.t0+(px-c.L)/c.iw*(c.t1-c.t0),rows=[];let tt=null;
      for(const sr of c.series){let best=null,bd=Infinity;for(const p of sr.pts){const d=Math.abs(p[0]-t);if(d<bd){bd=d;best=p;}}if(best&&bd<=c.gap){tt=best[0];rows.push([sr,best]);}}
      if(tt==null){hide(el);return;}
      const line=svg.querySelector('.tc-crosshair');if(line){const x=c.X(tt).toFixed(1);line.setAttribute('x1',x);line.setAttribute('x2',x);line.style.display='';}
      tip.innerHTML='<div class="tc-sub">Recorded samples</div>'+rows.map(([sr,[time,v]])=>`<div><i class="tc-key ${sr.dash?'tc-dash':''}" style="border-top-color:${esc(sr.color)}"></i><span class="tc-value">${v==null?'—':c.fv(v)}</span> <span class="tc-sub">${esc(sr.name)} · ${fmtT(time)}</span></div>`).join('');
      tip.style.display='block';const lx=ev.clientX-el.getBoundingClientRect().left;tip.style.left=Math.max(4,Math.min(lx+12,el.clientWidth-tip.offsetWidth-4))+'px';tip.style.top='34px';
    });
    el.addEventListener('pointerleave',()=>hide(el));
  }
  const observer=typeof ResizeObserver==='function'?new ResizeObserver(entries=>{for(const {target:el} of entries){const state=states.get(el);if(!el.isConnected){observer.unobserve(el);continue;}if(state&&el.clientWidth>0&&el.clientWidth!==state.width)render(el,state);}}):null;
  // Live panels replace their DOM on refresh; release observations of removed charts.
  if(observer)new MutationObserver(records=>{for(const record of records)for(const node of record.removedNodes){if(node.nodeType!==1||node.isConnected)continue;if(node.classList.contains('terminal-chart'))observer.unobserve(node);for(const el of node.querySelectorAll('.terminal-chart'))observer.unobserve(el);}}).observe(document.documentElement,{childList:true,subtree:true});
  if(!observer)window.addEventListener('resize',()=>document.querySelectorAll('.terminal-chart').forEach(el=>{const state=states.get(el);if(state&&el.clientWidth>0&&el.clientWidth!==state.width)render(el,state);}));
  function draw(el,options){
    if(!el)return;let state=states.get(el);if(!state){state={};states.set(el,state);bindHover(el);}state.o=normalize(options);el.classList.add('terminal-chart');render(el,state);if(observer)observer.observe(el);
  }
  return {draw};
})();
</script>"""


def inject(html: str) -> str:
    """Install one shared chart engine before the page's own inline scripts."""
    if 'id="bench-terminal-charts-script"' in html:
        return html
    return html.replace("</head>", _STYLE + _SCRIPT + "</head>", 1)
