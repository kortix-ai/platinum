"""Shared Benchmaxxer terminal shell; navigation never schedules benchmark work."""

SIDEBAR = r"""
<aside id="panel-sidebar" class="panel-sidebar" aria-label="Benchmaxxer navigation">
 <button type="button" class="panel-mobile-close" data-panel-close aria-label="Close navigation">[x]</button>
 <a class="panel-brand" href="/#overview" data-h="#overview"><span class="panel-mark" aria-hidden="true">[B]</span><span>Benchmaxxer<small>BENCHMARK LAB</small></span></a>
 <button type="button" class="panel-jump" id="panel-jump" aria-label="Find tests or pages" aria-keyshortcuts="Control+K Meta+K"><span aria-hidden="true">&gt;</span> find tests / pages <kbd>^K</kbd></button>
 <nav id="nav" aria-label="Primary navigation"><div class="panel-nav-label">[ BENCHMARK ]</div>
  <a href="/#overview" data-h="#overview" data-t="overview" aria-label="Overview"><span class="panel-branch" aria-hidden="true">+--</span>Overview</a>
  <a href="/#tests" data-h="#tests" data-t="tests" aria-label="Tests"><span class="panel-branch" aria-hidden="true">+--</span>Tests</a>
  <a href="/#e2e" data-h="#e2e" data-t="e2e" aria-label="End-to-end"><span class="panel-branch" aria-hidden="true">+--</span>End-to-end</a>
  <a href="/loadlab" id="ll" aria-label="Loads"><span class="panel-branch" aria-hidden="true">+--</span>Loads</a>
  <a href="/#eval" data-h="#eval" data-t="eval" aria-label="Metrics"><span class="panel-branch" aria-hidden="true">`--</span>Metrics</a>
  <div class="panel-nav-label">[ CONTEXT ]</div>
  <details id="operations-nav"><summary><span class="panel-branch" aria-hidden="true">`--</span>Operations</summary><div class="ops-menu">
   <a href="/#operations" data-h="#operations" data-t="operations"><span class="panel-branch" aria-hidden="true">+--</span>Snapshots</a>
   <a href="/#findings" data-h="#findings" data-t="findings"><span class="panel-branch" aria-hidden="true">+--</span>Findings</a>
   <a href="/#wins" data-h="#wins" data-t="wins"><span class="panel-branch" aria-hidden="true">+--</span>Changes</a>
   <a href="/#twin" data-h="#twin" data-t="twin"><span class="panel-branch" aria-hidden="true">`--</span>Test machine</a>
  </div></details>
 </nav>
 <div class="panel-source-card"><div class="panel-nav-label">[ EVIDENCE ]</div><strong id="sidebar-source">Connecting…</strong><div id="sidebar-mode">Mode unavailable</div><div id="sidebar-cohort" title="Exact saved cohort">Cohort unavailable</div><small>Definitions != passing runs.</small></div>
</aside>
<button type="button" class="panel-backdrop" data-panel-close aria-label="Close navigation" tabindex="-1"></button>
<dialog id="panel-command" aria-label="Find a page or test"><div class="panel-command-field"><input id="panel-command-query" type="search" aria-label="Find a page or test" placeholder="Find a page or search native tests…" autocomplete="off"><button type="button" id="panel-command-close" aria-label="Close search">Esc</button></div><div id="panel-command-items"></div><button type="button" id="panel-command-test">Search native test inventory</button></dialog>
"""

FOOTER = r"""<footer class="panel-statusbar"><span><kbd>/</kbd> Search <kbd>^K</kbd> Navigate <kbd>Esc</kbd> Close</span><span id="panel-definition-counts" title="Definition counts, not a combined passing-test total">Evidence unavailable</span></footer>"""

STYLE = r"""<style>
@font-face{font-family:IoskeleyMono;src:url('/assets/IoskeleyMono-SemiCondensed.woff2') format('woff2');font-style:normal;font-weight:400;font-display:swap}
@font-face{font-family:IoskeleyMono;src:url('/assets/IoskeleyMono-SemiCondensedSemiBold.woff2') format('woff2');font-style:normal;font-weight:600;font-display:swap}
:root{--bg:#000;--card:#000;--line:#40205b;--ring:#b64dff;--fg:#f5edff;--mut:#c29bea;--dim:#ac75df;--ok:#36ffb2;--bad:#ff5c85;--warn:#ffd347;--run:#b94aff;--accent:#c16aff;--cyan:#46e5ff;--sans:IoskeleyMono,ui-monospace,SFMono-Regular,Consolas,monospace;--mono:var(--sans);--rail:176px}
html,body{background:#000}body{padding-left:var(--rail);padding-bottom:30px;font-family:var(--mono);font-size:13px;line-height:1.35;font-variant-ligatures:none;font-feature-settings:'liga' 0;font-variant-numeric:tabular-nums}
.panel-sidebar{position:fixed;inset:0 auto 0 0;width:var(--rail);z-index:30;background:#000;border-right:1px solid var(--line);padding:14px 10px;display:flex;flex-direction:column;gap:12px;overflow-y:auto}
.panel-brand{display:flex;align-items:center;gap:8px;padding:0 5px;color:var(--fg);font:600 15px/1.3 var(--mono);text-decoration:none!important}.panel-brand small{display:block;color:var(--cyan);font:10px/1.6 var(--mono);letter-spacing:.6px}.panel-mark{color:var(--accent);font:17px var(--mono);flex:none}.panel-mobile-close{display:none}
.panel-jump{display:flex;justify-content:space-between;gap:5px;align-items:center;border:1px solid var(--line);border-radius:0;background:#000;color:var(--mut);font:12px var(--mono);padding:6px;cursor:pointer}.panel-jump>span{color:var(--accent)}.panel-jump kbd{white-space:nowrap}.panel-nav-label{font-size:11px;letter-spacing:.8px;color:var(--cyan);padding:0 6px;margin:5px 0 7px}
.panel-sidebar #nav{display:flex;flex-direction:column;align-items:stretch;gap:0;padding:0;margin:0;max-width:none;flex-wrap:nowrap}.panel-sidebar #nav>a{display:flex;align-items:center;gap:7px;border:0;border-left:2px solid transparent;border-radius:0;padding:6px;font-size:13px;color:var(--mut);text-decoration:none}.panel-branch{color:var(--accent);flex:none;white-space:pre}.panel-sidebar #nav>a:hover{background:#180026;color:var(--fg)}.panel-sidebar #nav>a.on{background:#26003c;border-left-color:var(--accent);color:#e6b5ff;font-weight:400}
.panel-sidebar #operations-nav{margin:0;border:0;background:none;position:static}.panel-sidebar #operations-nav>summary{font-size:13px;padding:6px;border:0;border-radius:0;color:var(--mut);list-style:none;cursor:pointer}.panel-sidebar #operations-nav>summary .panel-branch{margin-right:7px}.panel-sidebar #operations-nav>summary.on{background:#26003c;color:#e6b5ff}.panel-sidebar #operations-nav>summary::after{content:'[+]';float:right;color:var(--accent)}.panel-sidebar #operations-nav[open]>summary::after{content:'[-]'}.panel-sidebar .ops-menu{position:static;box-shadow:none;border:0;border-left:1px solid var(--line);background:none;min-width:0;padding:3px 0 0 9px;margin-left:14px}.panel-sidebar .ops-menu a{display:flex;gap:6px;font-size:12px;padding:5px 3px;border:0;border-radius:0;color:var(--mut)}.panel-sidebar .ops-menu a.on{color:var(--cyan);background:#180026}
.panel-source-card{margin-top:auto;border:1px solid var(--line);border-radius:0;padding:10px;font-size:11px;color:var(--mut);line-height:1.7;min-width:0}.panel-source-card .panel-nav-label{padding:0;margin:0 0 4px}.panel-source-card strong{font-weight:400;color:var(--fg);font-size:12px}.panel-source-card strong::before{content:'* ';color:var(--accent)}.panel-source-card div,.panel-source-card small{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.panel-source-card small{font-size:10px;margin-top:5px;color:var(--dim)}
header.panel-topbar{position:sticky;top:0;z-index:20;background:#000;border-bottom:1px solid var(--line)}.panel-topbar .bar{max-width:none;min-height:36px;padding:0 12px;gap:9px;flex-wrap:nowrap}.panel-crumb{font-size:12px;text-transform:uppercase;letter-spacing:1px;color:var(--cyan)}.panel-crumb b{font-weight:400;color:var(--fg)}.panel-topbar .env{font-size:10px;letter-spacing:.5px;border:0;padding:0;color:var(--dim)}.panel-topbar .upd{font-size:10px;margin-left:auto;white-space:nowrap}.panel-topbar .source-bar{padding-top:4px;padding-bottom:4px;border-top:1px solid var(--line);min-height:30px;font-size:11px}
.panel-header-actions{display:flex;align-items:center;gap:7px;margin-left:10px}.panel-header-actions a,.panel-header-actions button{font:12px var(--mono);line-height:1.3;padding:5px 9px;border:1px solid var(--line);border-radius:2px;background:#000;color:var(--fg);text-decoration:none;cursor:pointer}.panel-header-actions button{background:#aa29f5;border-color:var(--accent);color:white}.panel-header-actions button:disabled{opacity:.5;cursor:wait}#sidebar-toggle{display:none;border:1px solid var(--line);background:none;border-radius:0;color:var(--accent);font:14px var(--mono);padding:3px 6px}
body>main{max-width:1680px;margin:0 auto;padding:10px 12px 24px;min-width:0}.page-intro{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
.panel-statusbar{position:fixed;bottom:0;left:var(--rail);right:0;z-index:20;background:#000;border-top:1px solid var(--line);min-height:26px;padding:4px 20px;display:flex;justify-content:space-between;gap:15px;color:var(--dim);font-size:11px;line-height:1.5}.panel-statusbar kbd,.panel-jump kbd{background:#1b002c;border:1px solid var(--line);border-radius:0;padding:0 3px;color:var(--accent);font:10px var(--mono)}.panel-statusbar kbd:not(:first-child){margin-left:9px}.panel-backdrop{display:none}
#panel-command{width:min(580px,calc(100vw - 32px));padding:0;color:var(--fg);background:#050505;border:1px solid #4a335f;border-radius:8px;box-shadow:0 20px 100px #000;font:13px var(--mono)}#panel-command::backdrop{background:#000c}.panel-command-field{display:flex;gap:10px;padding:14px;border-bottom:1px solid var(--line)}#panel-command-query{width:100%;border:0;background:none;color:var(--fg);font:14px var(--mono);outline:none}#panel-command-close{border:1px solid var(--line);background:none;color:var(--mut);border-radius:3px;padding:3px 6px;font:11px var(--mono);cursor:pointer}#panel-command-items{padding:7px}#panel-command-items a{display:block;color:var(--mut);padding:10px;border-radius:4px;text-decoration:none}#panel-command-items a:hover,#panel-command-items a:focus{background:#27183b;color:#d7b4ff}#panel-command-test{display:block;text-align:left;width:calc(100% - 14px);margin:0 7px 7px;border:0;border-radius:4px;padding:10px;color:var(--accent);background:#15101c;font:12px var(--mono);cursor:pointer}
.benchmark-summary,.evidence-metrics{font-family:var(--mono);font-size:13px;line-height:1.35}.benchmark-summary h2{font:400 14px/1.3 var(--mono);letter-spacing:0}.benchmark-summary h3,.evidence-metrics h3{font:400 13px/1.35 var(--mono)}.benchmark-summary p,.evidence-metrics p{font-size:12px;line-height:1.4;margin:4px 0}.benchmark-summary .benchmark-note,.benchmark-summary .benchmark-summary-note,.evidence-metrics .meta{font-size:11px;line-height:1.4}
main table{font-family:var(--mono)}main th{background:#ba62ff;color:#130020;border-color:#ba62ff;font-size:11px;line-height:13px;padding:2px 7px;white-space:nowrap}
.benchmark-summary th,.evidence-metrics th{padding:2px 7px;color:#130020;background:#ba62ff;border-color:#ba62ff;font-size:11px;font-weight:600;letter-spacing:.3px;text-transform:uppercase;line-height:13px;white-space:nowrap}
.benchmark-summary td,.evidence-metrics td{padding:4px 8px;font-size:13px;line-height:1.3;min-width:0;border-color:#271137}
.benchmark-summary th:first-child,.benchmark-summary td:first-child,.evidence-metrics th:first-child,.evidence-metrics td:first-child{padding-left:9px}.benchmark-summary th:last-child,.benchmark-summary td:last-child,.evidence-metrics th:last-child,.evidence-metrics td:last-child{padding-right:9px}
.benchmark-summary tbody tr:hover>td{background:#170023}.benchmark-summary td p{font-size:11px;margin:3px 0;color:var(--mut)}.benchmark-summary code{font-size:11px;color:var(--cyan)}.benchmark-summary a{color:#d493ff;text-decoration:none}.benchmark-summary a:hover{text-decoration:underline}.benchmark-verdict{font-size:11px!important;letter-spacing:.4px}
.benchmark-summary details,.evidence-metrics details{border-radius:0;margin-top:4px}
.benchmark-summary summary,.evidence-metrics summary{font-size:12px;line-height:1.35;padding:4px 8px}
.benchmark-summary .benchmark-detail,.evidence-metrics .evidence-detail{padding:8px}
.benchmark-summary .benchmark-detail h3{margin-top:12px}
.benchmark-summary .benchmark-id{display:block;max-width:270px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;margin-top:2px}
.benchmark-summary td details{margin-top:2px}.benchmark-summary td p{font-size:11px;line-height:1.3;margin:2px 0}
.benchmark-summary .benchmark-section-title{font-size:13px;margin:10px 0 4px}
.benchmark-summary .benchmark-objective{margin:0 0 10px;padding:8px}
.benchmark-summary .benchmark-toolbar{margin:8px 0;gap:7px}
.benchmark-summary .benchmark-inventory-tabs{padding-bottom:6px;margin-bottom:4px}
.benchmark-summary .benchmark-button{padding:4px 7px;border-radius:0}
.benchmark-summary .benchmark-filter input,.benchmark-summary .benchmark-filter select{padding:4px 7px;min-height:28px;border-radius:0}
.benchmark-summary .benchmark-pager{margin:6px 0}
.benchmark-summary td strong{font-weight:600}.benchmark-summary .benchmark-command{display:block;max-width:360px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.benchmark-sr-label{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
.benchmark-inventory{min-width:0}.benchmark-inventory-tabs{display:flex;gap:5px;flex-wrap:wrap;padding:0 0 12px;margin-bottom:8px;border-bottom:1px solid var(--line)}.benchmark-button{border:1px solid var(--line);border-radius:4px;background:#050505;color:var(--mut);padding:6px 9px;font:12px var(--mono);cursor:pointer;white-space:nowrap}.benchmark-button:hover{background:#17101f;border-color:#5e3f7b;color:var(--fg)}.benchmark-button.selected{background:#2b1741;border-color:#6c438e;color:#dcb9ff}.benchmark-button:disabled{opacity:.35;cursor:not-allowed}.benchmark-toolbar{display:flex;align-items:end;gap:10px;flex-wrap:wrap;margin:14px 0}.benchmark-filter{display:flex;flex-direction:column;gap:5px;font-size:10px;color:var(--mut);letter-spacing:.3px}.benchmark-filter input,.benchmark-filter select{border:1px solid #312b38;background:#050505;color:var(--fg);border-radius:4px;padding:7px 9px;min-height:32px;font:12px var(--mono);outline:none;min-width:150px}.benchmark-filter input:focus,.benchmark-filter select:focus{border-color:#a861ec;box-shadow:0 0 0 2px #9f45e51f}.benchmark-search{flex:1;min-width:220px}.benchmark-search input{width:100%}.benchmark-pager{display:flex;justify-content:space-between;align-items:center;gap:12px;margin:12px 0}.benchmark-pager p{margin:0;font-size:11px}.benchmark-pager>div{display:flex;align-items:center;gap:9px;font-size:11px;color:var(--mut)}.benchmark-inventory>.scroll{border:1px solid var(--line);border-radius:3px;max-height:65vh;overflow:auto}.benchmark-inventory>.scroll>table{min-width:940px}.benchmark-inventory>.scroll>table>thead{position:sticky;top:0;z-index:2}.benchmark-inventory>.scroll>table>tbody>tr>td:first-child{min-width:205px;max-width:280px}.benchmark-inventory>.scroll>table>tbody>tr>td:nth-child(2){min-width:170px;max-width:310px}.benchmark-inventory>.scroll>table>tbody>tr>td:last-child{min-width:180px;max-width:350px}.benchmark-inventory .benchmark-detail{min-width:280px;max-width:650px}.benchmark-inventory .benchmark-detail .scroll{max-height:380px;overflow:auto}.benchmark-summary .benchmark-objective{border:1px solid var(--line);border-radius:3px;padding:12px;margin:0 0 22px}.benchmark-objective>.scroll>table{min-width:680px}
.director-overview{display:flex;flex-direction:column;gap:8px}
.director-top{display:grid;grid-template-columns:1.15fr 1fr 1fr;gap:10px}
.director-middle{display:grid;grid-template-columns:1.75fr 1fr;gap:10px;align-items:stretch}
.director-bottom{display:grid;grid-template-columns:1.2fr 1fr 1fr;gap:10px}
.director-pane{position:relative;min-width:0;border:1px solid var(--line);border-radius:0;padding:9px 10px 6px;background:#000}
.benchmark-summary .director-pane>h2{position:absolute;top:-9px;left:9px;background:#000;padding:0 5px;margin:0;color:var(--accent);text-transform:uppercase;font:400 12px/16px var(--mono);letter-spacing:.8px;max-width:calc(100% - 20px);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.director-pane>.scroll{max-height:calc(100% - 35px);overflow:auto}
.director-pane th{font-size:11px;white-space:nowrap}.director-pane td{font-size:13px;padding:4px 7px;line-height:1.3;white-space:nowrap}
.director-pane .director-caption{font-size:10px;line-height:1.5;color:var(--dim);margin:7px 0 0}
.director-top .director-caption{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
.director-key-values table thead{display:none}.director-key-values td{padding:1px 0;border:0;font-size:13px;line-height:17px;white-space:normal}
.director-key-values td:first-child{color:var(--mut);padding-left:0;width:47%}.director-key-values td:last-child{text-align:right;padding-right:0}
.director-key-values .scroll{overflow:visible;max-height:none}
.director-clip{display:block;max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.director-key-values code.director-clip{max-width:190px;font-size:12px;white-space:nowrap}
.director-diagnostic{display:block;max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--mut)}
.director-failures td:nth-child(2){max-width:85px}.director-failures .director-clip{max-width:90px}
.director-gauge,.director-family{display:grid;grid-template-columns:minmax(110px,1fr) minmax(70px,1.3fr) auto;gap:8px;align-items:center;min-height:19px;font-size:13px;line-height:18px;color:var(--mut)}
.director-gauge b,.director-family b{font-weight:400;color:var(--fg);white-space:nowrap}
.director-meter{display:grid;grid-template-columns:repeat(28,1fr);gap:3px;height:10px;min-width:0;overflow:hidden}
.director-meter i{background:#19052b;border-left:1px solid #6b278f}.director-meter .filled{background:var(--accent)}
.director-meter.mint .filled{background:var(--ok)}.director-meter.coral .filled{background:var(--bad)}.director-meter.amber .filled{background:var(--warn)}
.director-mint{color:var(--ok)!important}.director-coral{color:var(--bad)!important}.director-amber{color:var(--warn)!important}.director-accent{color:var(--accent)!important}
.director-atlas{display:grid;grid-template-columns:repeat(33,minmax(0,1fr));gap:2px;margin-top:4px}
.director-atlas a{display:block;height:7px;border-radius:0;background:#000;box-shadow:inset 0 0 0 1px #63258c;outline-offset:1px}
.director-atlas a.mint{background:var(--ok);box-shadow:none}.director-atlas a.coral{background:var(--bad);box-shadow:none}.director-atlas a.accent{background:#b94aff;box-shadow:none}
.director-atlas a:hover{background:var(--cyan);box-shadow:0 0 0 1px var(--cyan)}
.director-atlas-legend{display:flex;gap:10px;flex-wrap:wrap;margin-top:7px;font-size:9px;color:var(--dim)}
.director-bottom .director-pane{min-height:170px}.director-bottom .director-family{grid-template-columns:minmax(110px,1fr) minmax(60px,1fr) auto;min-height:25px;font-size:12px}
.director-bottom .director-pane td{font-size:12px;padding:4px 6px}.director-bottom .director-pane>.scroll{max-height:140px}
:focus-visible{outline:2px solid #bb7cf3!important;outline-offset:3px}
@media(max-width:1200px){.director-top{grid-template-columns:1fr 1fr}.director-top>section:last-child{grid-column:1/-1}.director-middle{grid-template-columns:1.4fr 1fr}.director-bottom{grid-template-columns:1fr 1fr}.director-bottom>section:last-child{grid-column:1/-1}.director-loads table{min-width:620px}.director-key-values .director-clip{max-width:300px}}
@media(max-width:900px){body{padding-left:0}.panel-sidebar{transform:translateX(-100%);visibility:hidden}.sidebar-open .panel-sidebar{transform:translateX(0);visibility:visible}.sidebar-open .panel-backdrop{display:block;position:fixed;inset:0;z-index:25;border:0;background:#000a}.sidebar-open{overflow:hidden}#sidebar-toggle{display:inline-block}.panel-topbar .bar{padding:0 16px}.panel-topbar .env{display:none}.panel-topbar .upd{font-size:9px}.panel-header-actions{margin-left:auto}.panel-statusbar{left:0;padding-left:16px;padding-right:16px}body>main{padding:16px}.director-top{grid-template-columns:1fr 1fr}}
@media(max-width:900px){.panel-mobile-close{display:block;position:absolute;top:8px;right:5px;border:0;background:#000;color:var(--accent);font:12px var(--mono);padding:4px;cursor:pointer}}
@media(max-width:640px){.director-top,.director-middle,.director-bottom{grid-template-columns:1fr;height:auto}.director-top>section:last-child,.director-bottom>section:last-child{grid-column:auto}.director-middle>.director-pane{min-height:280px}.director-pane>.scroll{max-height:400px}.panel-topbar .upd{display:none}.panel-header-actions a{display:none}.panel-crumb{font-size:10px;letter-spacing:.7px}.panel-statusbar>span:first-child{display:none}.panel-statusbar{justify-content:center;font-size:9px}.benchmark-toolbar{gap:8px}.benchmark-filter{flex:1;min-width:135px}.benchmark-search{min-width:100%;flex-basis:100%}.benchmark-filter input,.benchmark-filter select{width:100%;min-width:0}.benchmark-pager{flex-direction:column;align-items:stretch;gap:8px}.benchmark-pager>div{justify-content:space-between}.page-intro h1{font-size:17px}.director-key-values .director-clip{max-width:185px}}
</style>"""

SCRIPT = r"""<script>
window.BenchShell=(()=>{
 let sourceId=null;
 const labels={overview:'Overview',tests:'Tests',e2e:'End-to-end',eval:'Metrics',operations:'Production snapshots',findings:'Findings',wins:'Changes',twin:'Test machine'};
 const count=value=>Number.isInteger(value)&&value>=0?value.toLocaleString():'unavailable';
 function setText(id,text){const node=document.getElementById(id);if(node)node.textContent=text;}
 function update(source,benchmark,readOnly,catalog={}){
  sourceId=source?.id||null;
  setText('sidebar-source',source?.label||source?.id||'Source unavailable');
  setText('sidebar-mode',readOnly===true?'Read-only evidence':readOnly===false?'Interactive source':'Mode unavailable');
  const cohort=benchmark?.coverage?.cohort_id||'Cohort unavailable';setText('sidebar-cohort',cohort);const c=document.getElementById('sidebar-cohort');if(c)c.title=cohort;
  const journeys=benchmark?.journey_inventory;setText('panel-definition-counts',count(benchmark?.coverage?.defined_cases)+' variants · '+(journeys?.availability==='available'?count(journeys.rows?.length):'unavailable')+' journeys · '+count(catalog?.inventory?.registered_checks)+' registry definitions');
  document.querySelectorAll('a[data-h]').forEach(link=>{link.href='/'+(sourceId?'?source='+encodeURIComponent(sourceId):'')+link.dataset.h;});
  const loads=document.getElementById('ll');if(loads)loads.href='/loadlab'+(sourceId?'?source='+encodeURIComponent(sourceId):'');
 }
 function queryTests(query){const url=new URL('/',location.origin);if(sourceId)url.searchParams.set('source',sourceId);if(query)url.searchParams.set('test_query',query.slice(0,256));url.hash='tests';location.assign(url);}
 document.addEventListener('DOMContentLoaded',()=>{
  const sidebar=document.getElementById('panel-sidebar'),toggle=document.getElementById('sidebar-toggle'),dialog=document.getElementById('panel-command'),input=document.getElementById('panel-command-query'),items=document.getElementById('panel-command-items'),test=document.getElementById('panel-command-test');
  const isLoad=location.pathname.startsWith('/loadlab');
  function crumb(){const key=isLoad?'loads':String(location.hash||'#overview').slice(1).split(':')[0];setText('panel-page-label',isLoad?'Loads':labels[key]||'Overview');if(isLoad){const link=document.getElementById('ll');link?.classList.add('on');link?.setAttribute('aria-current','page');}}
  crumb();window.addEventListener('hashchange',crumb);
  function drawer(open,restore=true){document.body.classList.toggle('sidebar-open',open);toggle?.setAttribute('aria-expanded',String(open));toggle?.setAttribute('aria-label',open?'Close navigation':'Open navigation');const main=document.querySelector('main');if(main)main.inert=open;if(open){sidebar.setAttribute('role','dialog');sidebar.setAttribute('aria-modal','true');sidebar.querySelector('a')?.focus();}else{sidebar.removeAttribute('role');sidebar.removeAttribute('aria-modal');if(restore)toggle?.focus();}}
  toggle?.addEventListener('click',()=>drawer(!document.body.classList.contains('sidebar-open')));
  document.querySelectorAll('[data-panel-close]').forEach(button=>button.addEventListener('click',()=>drawer(false)));
  sidebar.addEventListener('click',event=>{if(event.target.closest('a')&&document.body.classList.contains('sidebar-open'))drawer(false,false);});
  matchMedia('(min-width:901px)').addEventListener('change',event=>{if(event.matches&&document.body.classList.contains('sidebar-open'))drawer(false,false);});
  function paletteRows(){const query=input.value.toLowerCase().trim();items.replaceChildren();document.querySelectorAll('#nav>a').forEach(link=>{const label=link.getAttribute('aria-label')||link.textContent;if(query&&!label.toLowerCase().includes(query))return;const copy=document.createElement('a');copy.href=link.href;copy.textContent=label;items.append(copy);});test.textContent=input.value?'Search native tests for “'+input.value+'”':'Search the complete native test inventory';}
  function openPalette(){if(document.body.classList.contains('sidebar-open'))drawer(false,false);input.value='';paletteRows();dialog.showModal();input.focus();}
  document.getElementById('panel-jump')?.addEventListener('click',openPalette);document.getElementById('panel-command-close')?.addEventListener('click',()=>dialog.close());input.addEventListener('input',paletteRows);test.addEventListener('click',()=>queryTests(input.value));input.addEventListener('keydown',event=>{if(event.key==='Enter'){event.preventDefault();const first=items.querySelector('a');if(first)location.assign(first.href);else queryTests(input.value);}});
  document.getElementById('panel-refresh')?.addEventListener('click',async event=>{const button=event.currentTarget;button.disabled=true;button.textContent='Refreshing…';try{if(typeof tick==='function')await tick();if(!isLoad&&typeof loadInventory==='function')await loadInventory();}finally{button.disabled=false;button.textContent='Refresh evidence';}});
  document.addEventListener('keydown',event=>{
   if((event.metaKey||event.ctrlKey)&&event.key.toLowerCase()==='k'){event.preventDefault();if(!dialog.open)openPalette();return;}
   if(event.key==='Escape'&&document.body.classList.contains('sidebar-open')){event.preventDefault();drawer(false);return;}
   if(event.key==='Tab'&&document.body.classList.contains('sidebar-open')){const nodes=[...sidebar.querySelectorAll('a,button,summary')].filter(node=>node.checkVisibility());const first=nodes[0],last=nodes[nodes.length-1];if(event.shiftKey&&document.activeElement===first){event.preventDefault();last?.focus();}else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first?.focus();}}
   if(event.key==='/'&&!event.metaKey&&!event.ctrlKey&&!event.target.closest('input,textarea,select,[contenteditable]')){event.preventDefault();const query=document.querySelector('section.tab.on [data-benchmark-control=query]');if(query)query.focus();else openPalette();}
  });
 });
 return {update};
})();
</script>"""


def inject(html):
    return (html.replace('__BENCHMAXXER_SIDEBAR__', SIDEBAR)
            .replace('</body>', FOOTER + '</body>', 1)
            .replace('</head>', STYLE + SCRIPT + '</head>', 1))
