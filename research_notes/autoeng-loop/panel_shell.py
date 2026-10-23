"""Shared Benchmaxxer terminal shell; navigation never schedules benchmark work."""

SIDEBAR = r"""
<aside id="panel-sidebar" class="panel-sidebar" aria-label="Benchmaxxer navigation">
 <button type="button" class="panel-mobile-close" data-panel-close aria-label="Close navigation">×</button>
 <a class="panel-brand" href="/#overview" data-h="#overview"><span class="panel-mark" aria-hidden="true">B</span><span>Benchmaxxer<small>BENCHMARK LAB</small></span></a>
 <button type="button" class="panel-jump" id="panel-jump" aria-label="Find tests or pages" aria-keyshortcuts="Control+K Meta+K">Find tests / pages <kbd>Ctrl K</kbd></button>
 <nav id="nav" aria-label="Primary navigation"><div class="panel-nav-label">BENCHMARK</div>
  <a href="/#overview" data-h="#overview" data-t="overview" aria-label="Overview">Overview</a>
  <a href="/#tests" data-h="#tests" data-t="tests" aria-label="Tests">Tests</a>
  <a href="/#e2e" data-h="#e2e" data-t="e2e" aria-label="End-to-end">End-to-end</a>
  <a href="/loadlab" id="ll" aria-label="Loads">Loads</a>
  <a href="/#eval" data-h="#eval" data-t="eval" aria-label="Metrics">Metrics</a>
  <details id="operations-nav"><summary>Operations</summary><div class="ops-menu">
   <a href="/#operations" data-h="#operations" data-t="operations">Snapshots</a>
   <a href="/#findings" data-h="#findings" data-t="findings">Findings</a>
   <a href="/#wins" data-h="#wins" data-t="wins">Changes</a>
   <a href="/#twin" data-h="#twin" data-t="twin">Test machine</a>
  </div></details>
 </nav>
 <details class="panel-source-card"><summary><strong id="sidebar-source">Connecting…</strong><span aria-hidden="true">/</span><span id="sidebar-mode">Mode unavailable</span></summary><div class="panel-source-detail"><div>Saved cohort</div><div id="panel-source-cohort">Cohort unavailable</div><p>Definitions aren't passes.</p></div></details>
</aside>
<button type="button" class="panel-backdrop" data-panel-close aria-label="Close navigation" tabindex="-1"></button>
<dialog id="panel-command" aria-label="Find a page or test"><div class="panel-command-field"><input id="panel-command-query" type="search" aria-label="Find a page or test" placeholder="Find a page or search native tests…" autocomplete="off"><button type="button" id="panel-command-close" aria-label="Close search">Esc</button></div><div id="panel-command-items"></div><button type="button" id="panel-command-test">Search native test inventory</button></dialog>
"""

FOOTER = r"""<footer class="panel-statusbar"><span><kbd>/</kbd> Search <kbd>^K</kbd> Navigate <kbd>Esc</kbd> Close</span><span id="panel-definition-counts" title="Definition counts, not a combined passing-test total">Evidence unavailable</span></footer>"""

STYLE = r"""<style>
@font-face{font-family:IoskeleyMono;src:url('/assets/IoskeleyMono-Regular.woff2') format('woff2');font-style:normal;font-weight:400;font-display:swap}
@font-face{font-family:IoskeleyMono;src:url('/assets/IoskeleyMono-SemiBold.woff2') format('woff2');font-style:normal;font-weight:600;font-display:swap}
:root{--bg:#000;--card:#000;--line:#2c292e;--ring:#b18bdf;--fg:#efeee9;--mut:#bdb9b1;--dim:#969087;--ok:#75bf9d;--bad:#e1747d;--warn:#d6ab67;--run:#e78b47;--accent:#b18bdf;--highlight:#edaf7c;--r:0;--sans:IoskeleyMono,ui-monospace,SFMono-Regular,Consolas,monospace;--mono:var(--sans);--rail:240px}
html,body{background:#000}
body{padding-left:var(--rail);padding-bottom:36px;color:var(--fg);font:14px/1.45 var(--mono);font-variant-ligatures:none;font-feature-settings:'liga' 0;font-variant-numeric:tabular-nums}
html{scroll-behavior:auto}
*,*::before,*::after{animation:none!important;transition:none!important;scroll-behavior:auto!important;scroll-snap-type:none!important;scroll-snap-align:none!important}

/* A readable terminal rail, not a second data table. */
.panel-sidebar{position:fixed;inset:0 auto 0 0;width:var(--rail);z-index:30;background:#000;border-right:1px solid var(--line);padding:20px 14px 14px;display:flex;flex-direction:column;gap:20px;overflow-y:auto}
.panel-brand{display:flex;align-items:center;gap:11px;padding:0 8px;color:var(--fg);font:600 17px/1.35 var(--mono);text-decoration:none!important}
.panel-brand small{display:block;color:var(--dim);font:10px/1.8 var(--mono);letter-spacing:1px}
.panel-mark{display:grid;place-items:center;width:30px;height:30px;border:1px solid #41334d;border-radius:0;background:#17121d;color:var(--accent);font:600 17px var(--mono);flex:none}.panel-mobile-close{display:none}
.panel-jump{display:flex;justify-content:space-between;gap:7px;align-items:center;border:1px solid var(--line);border-radius:0;background:#000;color:var(--mut);font:12px var(--mono);padding:9px 8px;cursor:pointer}
.panel-jump kbd{white-space:nowrap}
.panel-nav-label{font-size:11px;letter-spacing:1px;color:var(--dim);padding:0 9px;margin:8px 0 10px}
.panel-sidebar #nav{display:flex;flex-direction:column;align-items:stretch;gap:3px;padding:0;margin:0;max-width:none;flex-wrap:nowrap}
.panel-sidebar #nav>a{display:flex;align-items:center;gap:10px;border:0;border-radius:0;padding:8px 10px;font-size:14px;line-height:20px;color:var(--mut);text-decoration:none}
.panel-sidebar #nav>a:hover{background:#100e0b;color:var(--fg)}
.panel-sidebar #nav>a.on{background:#17131d;color:var(--fg);font-weight:600}
.panel-sidebar #operations-nav{margin:0;border:0;background:none;position:static}
.panel-sidebar #operations-nav>summary{font:14px/20px var(--mono);padding:8px 10px;border:0;border-radius:0;color:var(--mut);list-style:none;cursor:pointer}
.panel-sidebar #operations-nav>summary.on{background:#17131d;color:var(--fg)}
.panel-sidebar #operations-nav>summary::after{content:'+';float:right;color:var(--dim)}
.panel-sidebar #operations-nav[open]>summary::after{content:'−'}
.panel-sidebar .ops-menu{position:static;box-shadow:none;border:0;background:none;min-width:0;padding:4px 0 0;margin-left:16px}
.panel-sidebar .ops-menu a{display:flex;font-size:13px;padding:7px 10px;border:0;border-radius:0;color:var(--mut)}
.panel-sidebar .ops-menu a.on{color:var(--fg);background:#17131d}
.panel-source-card{margin-top:auto;border:1px solid var(--line);border-radius:0;background:#000;color:var(--mut);font:14px/1.45 var(--mono);min-width:0}
.panel-source-card>summary{display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 6px;padding:9px 8px;font:inherit;cursor:pointer;list-style:none}
.panel-source-card>summary::-webkit-details-marker{display:none}
.panel-source-card>summary::after{content:'+';margin-left:auto;color:var(--dim)}
.panel-source-card[open]>summary::after{content:'−'}
.panel-source-card strong{font-weight:400;color:var(--fg);overflow-wrap:anywhere}
.panel-source-detail{padding:10px 8px;border-top:1px solid var(--line);overflow-wrap:anywhere}
.panel-source-detail p{margin:8px 0 0}

header.panel-topbar{position:sticky;top:0;z-index:20;background:#000;border-bottom:1px solid var(--line)}
.panel-topbar .bar{display:flex;align-items:center;max-width:none;min-height:48px;padding:0 24px;gap:12px;flex-wrap:nowrap}
.panel-crumb{font-size:12px;text-transform:uppercase;letter-spacing:.8px;color:var(--mut)}
.panel-crumb b{font-weight:600;color:var(--fg)}
.panel-topbar .env{font-size:11px;border:0;padding:0;color:var(--dim)}
.panel-topbar .upd{font-size:11px;margin-left:auto;white-space:nowrap}
.panel-topbar .source-bar{padding-top:7px;padding-bottom:7px;border-top:1px solid var(--line);min-height:38px;font-size:12px}
.panel-header-actions{display:flex;align-items:center;gap:8px;margin-left:8px}
.panel-header-actions a,.panel-header-actions button{font:12px/18px var(--mono);padding:5px 10px;border:1px solid var(--line);border-radius:0;background:#000;color:var(--fg);text-decoration:none;cursor:pointer}
.panel-header-actions button{background:var(--accent);border-color:#dcc0f3 #8763ac #674781 #c7a3e6;box-shadow:inset 0 1px 0 #d1b0ed,inset 0 -1px 0 #956dbb,0 2px 0 #4e345f;color:#160f1d;font-weight:600}
.panel-header-actions button:not(:disabled):hover{background:#bc96e6}
.panel-header-actions button:not(:disabled):active{border-color:#674781 #c7a3e6 #dcc0f3 #8763ac;box-shadow:inset 0 1px 2px #75508d;background:#a580ce}
.panel-header-actions button:disabled{opacity:.5;cursor:wait}
#sidebar-toggle{display:none;border:1px solid var(--line);background:none;border-radius:0;color:var(--fg);font:17px var(--mono);padding:3px 7px}
body>main{max-width:1600px;margin:0 auto;padding:20px 24px 32px;min-width:0}
.page-intro{margin:0 0 16px;max-width:none}
.page-intro h1{font:600 21px/1.35 var(--mono);letter-spacing:-.3px;margin:0}
.page-intro.h{align-items:center;flex-wrap:wrap;gap:8px 16px}
.panel-statusbar{position:fixed;bottom:0;left:var(--rail);right:0;z-index:20;background:#000;border-top:1px solid var(--line);min-height:30px;padding:5px 24px;display:flex;justify-content:space-between;gap:16px;color:var(--dim);font-size:11px;line-height:18px}
.panel-statusbar kbd,.panel-jump kbd{background:#11100e;border:1px solid var(--line);border-radius:0;padding:1px 4px;color:var(--mut);font:11px var(--mono)}
.panel-statusbar kbd:not(:first-child){margin-left:10px}.panel-backdrop{display:none}
#panel-command{width:min(600px,calc(100vw - 32px));padding:0;color:var(--fg);background:#090807;border:1px solid #443a30;border-radius:0;box-shadow:0 20px 100px #000;font:14px var(--mono)}
#panel-command::backdrop{background:#000c}
.panel-command-field{display:flex;gap:12px;padding:16px;border-bottom:1px solid var(--line)}
#panel-command-query{width:100%;border:0;background:none;color:var(--fg);font:14px var(--mono);outline:none}
#panel-command-close{border:1px solid var(--line);background:none;color:var(--mut);border-radius:0;padding:4px 7px;font:12px var(--mono);cursor:pointer}
#panel-command-items{padding:7px}
#panel-command-items a{display:block;color:var(--mut);padding:11px;border-radius:0;text-decoration:none}
#panel-command-items a:hover,#panel-command-items a:focus{background:#1a1511;color:var(--fg)}
#panel-command-test{display:block;text-align:left;width:calc(100% - 14px);margin:0 7px 7px;border:0;border-radius:0;padding:11px;color:var(--accent);background:#15110d;font:13px var(--mono);cursor:pointer}

/* Neutral structure. Accent color means an outcome, selection or series. */
.benchmark-summary,.evidence-metrics{font-family:var(--mono);font-size:14px;line-height:1.45}
.benchmark-summary h2{font:600 16px/1.4 var(--mono);letter-spacing:0}
.benchmark-summary h3,.evidence-metrics h3{font:600 14px/1.45 var(--mono)}
.benchmark-summary p,.evidence-metrics p{font-size:13px;line-height:1.5;margin:6px 0}
.benchmark-summary .benchmark-note,.benchmark-summary .benchmark-summary-note,.evidence-metrics .meta{font-size:12px;line-height:1.5;color:var(--mut)}
main table{font-family:var(--mono)}
main th,.benchmark-summary th,.evidence-metrics th{padding:4px 10px;color:#d7d1c8;background:#0a0908;border-color:var(--line);border-bottom:1px solid #46382c;font-size:12px;font-weight:600;letter-spacing:.3px;text-transform:uppercase;line-height:16px;white-space:nowrap}
.benchmark-summary td,.evidence-metrics td{padding:5px 10px;font-size:14px;line-height:1.4;min-width:0;border-color:#25221e}
.benchmark-summary th:first-child,.benchmark-summary td:first-child,.evidence-metrics th:first-child,.evidence-metrics td:first-child{padding-left:10px}
.benchmark-summary th:last-child,.benchmark-summary td:last-child,.evidence-metrics th:last-child,.evidence-metrics td:last-child{padding-right:10px}
.benchmark-summary tbody tr:hover>td{background:#0e0d0b}
.benchmark-summary td strong{font-weight:600}
.benchmark-summary td p{font-size:12px;line-height:1.4;margin:3px 0;color:var(--mut)}
.benchmark-summary code,.evidence-metrics code{font-size:12px;color:var(--mut)}
.benchmark-summary a{color:var(--fg);text-decoration:none}
.benchmark-summary a:hover{text-decoration:underline}
.benchmark-verdict,.benchmark-inventory td>span.benchmark-unknown,.benchmark-inventory td>span.director-amber{display:inline-flex;align-items:center;width:fit-content;max-width:100%;padding:1px 6px;border:1px solid transparent;border-radius:0;font-size:12px!important;line-height:18px;letter-spacing:.15px}
.benchmark-verdict.benchmark-pass{color:var(--ok);background:color-mix(in srgb,var(--ok) 10%,transparent);border-color:color-mix(in srgb,var(--ok) 23%,transparent)}
.benchmark-verdict.benchmark-fail{color:var(--bad);background:color-mix(in srgb,var(--bad) 10%,transparent);border-color:color-mix(in srgb,var(--bad) 23%,transparent)}
.benchmark-summary .benchmark-unknown{color:var(--warn)}
.benchmark-verdict.benchmark-unknown,.benchmark-inventory td>span.benchmark-unknown,.benchmark-inventory td>span.director-amber{background:color-mix(in srgb,var(--warn) 8%,transparent);border-color:color-mix(in srgb,var(--warn) 20%,transparent)}
.benchmark-summary details,.evidence-metrics details{border-radius:0;margin-top:7px}
.benchmark-summary summary,.evidence-metrics summary{font:13px/18px var(--mono);padding:7px 10px;color:var(--mut)}
.benchmark-summary .benchmark-detail,.evidence-metrics .evidence-detail{padding:12px}
.benchmark-summary .benchmark-detail h3{margin-top:14px}
.benchmark-summary .benchmark-id{display:block;width:fit-content;max-width:290px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;margin-top:3px;padding:1px 5px;border:1px solid #29251f;border-radius:0;background:#14110e;color:var(--mut)}
.benchmark-summary td details{margin-top:3px}
.benchmark-summary td details>summary{font-size:12px;padding:0}
.benchmark-summary .benchmark-section-title{font-size:15px;margin:16px 0 7px}
.benchmark-summary .benchmark-objective{border:1px solid var(--line);border-radius:0;margin:0 0 18px;padding:13px}
.benchmark-summary .benchmark-command{display:block;max-width:390px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.benchmark-sr-label{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
.benchmark-inventory{min-width:0}
.benchmark-inventory-tabs{display:flex;gap:7px;flex-wrap:wrap;padding:0 0 10px;margin-bottom:8px;border-bottom:1px solid var(--line)}
.benchmark-button{border:1px solid var(--line);border-radius:0;background:#000;color:var(--mut);padding:6px 9px;font:13px/18px var(--mono);cursor:pointer;white-space:nowrap}
.benchmark-button:hover{background:#14110e;border-color:#55483b;color:var(--fg)}
.benchmark-button.selected{background:#19151e;border-color:#68517c;color:var(--fg)}
.benchmark-button:disabled{opacity:.4;cursor:not-allowed}
.benchmark-toolbar{display:flex;align-items:end;gap:9px;flex-wrap:wrap;margin:12px 0}
.benchmark-filter{display:flex;flex-direction:column;gap:5px;font-size:12px;color:var(--mut)}
.benchmark-filter input,.benchmark-filter select{border:1px solid #38342f;background:#000;color:var(--fg);border-radius:0;padding:6px 9px;min-height:33px;font:13px var(--mono);outline:none;min-width:155px}
.benchmark-filter input:focus,.benchmark-filter select:focus{border-color:var(--accent);outline:1px solid var(--accent);outline-offset:0}
.benchmark-search{flex:1;min-width:240px}.benchmark-search input{width:100%}
.benchmark-pager{display:flex;justify-content:space-between;align-items:center;gap:12px;margin:9px 0}
.benchmark-pager p{margin:0;font-size:12px}
.benchmark-pager>div{display:flex;align-items:center;gap:10px;font-size:12px;color:var(--mut)}
.benchmark-inventory>.scroll{border:1px solid var(--line);border-radius:0;max-height:62vh;overflow:auto}
.benchmark-inventory>.scroll>table{min-width:1040px}
.scroll{scroll-margin-top:calc(var(--panel-sticky-top,48px) + 8px)}
.scroll>table>thead>tr>th{position:sticky;top:var(--table-header-top,0px);z-index:3}
.benchmark-inventory>.scroll>table>tbody>tr>td:first-child{min-width:235px;max-width:310px}
.benchmark-inventory>.scroll>table>tbody>tr>td:nth-child(2){min-width:220px;max-width:400px}
.benchmark-inventory>.scroll>table>tbody>tr>td:last-child{min-width:150px;max-width:320px}
.benchmark-inventory .benchmark-detail{min-width:280px;max-width:680px}
.benchmark-inventory .benchmark-detail .scroll{max-height:420px;overflow:auto}
.benchmark-objective>.scroll>table{min-width:700px}
.metric-timeline{min-width:0;margin:0 0 16px}
.metric-screen-heading{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin:0 0 7px}
.benchmark-summary .metric-screen-heading h2{font:600 14px/1.4 var(--mono);margin:0}
.metric-trace-selector{display:flex;align-items:center;gap:6px;min-width:0;max-width:100%;font-size:14px;color:var(--mut)}
.metric-trace-selector>span{flex:none}.metric-trace-selector select{min-width:0;width:min(550px,45vw);max-width:100%;min-height:33px;padding:5px 9px;font:14px/1.4 var(--mono)}
.benchmark-summary .metric-trace-identity,.benchmark-summary .metric-trace-window{font-size:12px;line-height:1.5;margin:5px 0;overflow-wrap:anywhere}
.metric-trace-identity strong,.metric-trace-window strong{color:var(--fg);font-weight:500}
.metric-run-meta,.benchmark-summary .metric-run-meta{display:flex;align-items:center;flex-wrap:wrap;gap:5px 12px;min-width:0;margin:6px 0;color:var(--mut);font:14px/1.45 var(--mono);overflow-wrap:anywhere}
.metric-run-meta>span,.metric-run-meta>strong{min-width:0;max-width:100%}
.metric-run-meta strong{color:var(--fg);font-weight:600}
.metric-run-meta code{overflow-wrap:anywhere;white-space:normal}
.benchmark-summary .metric-run-meta p{margin:0;font:inherit}
.metric-run-meta .benchmark-verdict{font-size:inherit!important;line-height:inherit}
.metric-trace-state,.metric-trace-error{border:1px dashed var(--line);padding:12px!important;font-size:12px!important}
.metric-trace-error{color:var(--warn)!important}
.metric-chart-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin:10px 0 7px;align-items:stretch}
.metric-trace-card{display:flex;flex-direction:column;min-width:0;background:#000;border-radius:0}
.metric-trace-card>.terminal-chart{flex:1}
.benchmark-view-metrics>.benchmark-inventory{margin-top:18px}
@media(max-width:680px){.metric-chart-grid{grid-template-columns:1fr}.metric-screen-heading{align-items:stretch}.metric-trace-selector{width:100%;flex-direction:column;align-items:stretch;gap:4px}.metric-trace-selector select{width:100%}}

.director-overview{display:flex;flex-direction:column;gap:13px}
.director-top{display:grid;grid-template-columns:1.15fr 1fr 1fr;gap:12px}
.director-middle{display:grid;grid-template-columns:1.75fr 1fr;gap:12px;align-items:stretch}
.director-bottom{display:grid;grid-template-columns:1.2fr 1fr 1fr;gap:12px}
.director-middle .director-pane,.director-bottom .director-pane{display:flex;flex-direction:column}
.director-middle .director-pane>.scroll,.director-bottom .director-pane>.scroll{flex:none}
.director-middle .director-pane>.director-caption,.director-bottom .director-pane>.director-caption{margin-top:auto;padding-top:8px}
.director-pane{position:relative;min-width:0;border:1px solid var(--line);border-radius:0;padding:13px 13px 10px;background:#000}
.benchmark-summary .director-pane>h2{position:absolute;top:-9px;left:10px;background:#000;padding:0 6px;margin:0;color:var(--mut);text-transform:uppercase;font:600 12px/17px var(--mono);letter-spacing:.7px;max-width:calc(100% - 24px);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.director-pane>.scroll{max-height:none;overflow:visible}
.director-pane>.scroll>table>thead>tr>th{top:var(--panel-sticky-top,48px)}
.director-pane th{font-size:11px;padding:4px 7px}
.director-pane td{font-size:13px;padding:5px 7px;line-height:19px;white-space:nowrap}
.director-loads :is(th,td):nth-child(3),.director-loads :is(th,td):nth-child(4),.director-loads :is(th,td):nth-child(5){text-align:right}
.director-loads :is(th,td):last-child{text-align:center}
.director-pane .director-caption{font-size:11px;line-height:1.5;color:var(--dim);margin:8px 0 0}
.director-top .director-caption{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
.director-key-values table thead{display:none}
.director-key-values table{table-layout:fixed}
.director-key-values td{padding:5px 0;border:0;font-size:12.5px;line-height:20px;white-space:normal}
.director-key-values td:first-child{color:var(--mut);padding-left:0;width:45%;white-space:normal}
.director-key-values td:last-child{text-align:right;padding-right:0}
.director-key-values .scroll{overflow:visible;max-height:none}
.director-clip{display:block;max-width:230px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.director-key-values code.director-clip{max-width:200px;font-size:12px;white-space:nowrap}
.director-diagnostic{display:block;max-width:230px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--mut)}
.director-failures>.scroll>table{table-layout:fixed}
.director-failures :is(th,td){white-space:normal;overflow-wrap:anywhere}
.director-failures th:first-child{width:30%}.director-failures th:nth-child(2){width:22%}
.director-failures :is(.director-clip,.director-diagnostic){max-width:100%}
.director-gauge,.director-family{display:grid;grid-template-columns:minmax(140px,1.2fr) minmax(80px,1fr) 8ch;gap:9px;align-items:center;min-height:30px;font-size:13px;line-height:20px;color:var(--mut)}
.director-gauge b,.director-family b{font-weight:400;color:var(--fg);white-space:nowrap;text-align:right}
.director-meter-wrap{display:grid;min-width:0;gap:3px;font-family:var(--mono);font-variant-numeric:tabular-nums}
.director-meter{display:grid;grid-template-columns:repeat(var(--meter-segments,28),minmax(0,1fr));gap:2px;height:8px;min-width:0;color:var(--run)}
.director-meter i{display:block;min-width:0;height:8px;border:1px solid var(--line);background:#000}
.director-meter i.filled{background:currentColor;border-color:currentColor}
.director-meter.mint{color:var(--ok)}.director-meter.coral{color:var(--bad)}.director-meter.amber{color:var(--warn)}
.director-meter.unmeasured i{border-style:dashed}
.director-meter-scale{display:flex;justify-content:space-between;gap:3px;color:var(--mut);font:10px/1.2 var(--mono)}
.director-meter-wrap:has(.unmeasured) .director-meter-scale>span:not(:nth-child(2)){display:none}
.director-mint{color:var(--ok)!important}.director-coral{color:var(--bad)!important}.director-amber{color:var(--warn)!important}.director-accent{color:var(--accent)!important}.director-observed{color:var(--run)!important}
.director-atlas{display:grid;grid-template-columns:repeat(33,minmax(0,1fr));gap:2px;margin-top:4px}
.director-atlas a{display:block;height:8px;border-radius:0;background:#000;box-shadow:inset 0 0 0 1px #3b342c;outline-offset:1px}
.director-atlas a.mint{background:var(--ok);box-shadow:none}.director-atlas a.coral{background:var(--bad);box-shadow:none}.director-atlas a.observed{background:var(--run);box-shadow:none}
.director-atlas a:hover{background:var(--highlight);box-shadow:0 0 0 1px var(--highlight)}
.director-atlas a:focus-visible{outline:1px solid var(--fg);outline-offset:2px}
.director-atlas-legend{display:flex;gap:11px;flex-wrap:wrap;margin-top:8px;font-size:10px;color:var(--mut)}
.director-bottom .director-pane{min-height:195px}
.director-bottom .director-family{grid-template-columns:minmax(125px,1fr) minmax(80px,1fr) 8ch;min-height:32px;font-size:12px}
.director-bottom .director-pane td{font-size:12px;padding:5px 6px}
:focus-visible{outline:2px solid var(--accent)!important;outline-offset:3px}
@media(max-width:1400px){.director-top{grid-template-columns:1fr 1fr}.director-top>section:last-child{grid-column:1/-1}.director-middle{grid-template-columns:1fr}.director-bottom{grid-template-columns:1fr 1fr}.director-bottom>section:last-child{grid-column:1/-1}.director-key-values code.director-clip{max-width:240px}}
@media(max-width:900px){body{padding-left:0}.panel-sidebar{transform:translateX(-100%);visibility:hidden}.sidebar-open .panel-sidebar{transform:translateX(0);visibility:visible}.sidebar-open .panel-backdrop{display:block;position:fixed;inset:0;z-index:25;border:0;background:#000b}.sidebar-open{overflow:hidden}#sidebar-toggle{display:inline-block}.panel-topbar .bar{padding:0 16px}.panel-topbar .env{display:none}.panel-topbar .upd{font-size:10px}.panel-header-actions{margin-left:auto}.panel-statusbar{left:0;padding-left:16px;padding-right:16px}body>main{padding:16px}.panel-mobile-close{display:block;position:absolute;top:11px;right:7px;border:0;background:#000;color:var(--mut);font:13px var(--mono);padding:5px;cursor:pointer}}
@media(max-width:680px){.director-top,.director-middle,.director-bottom{grid-template-columns:1fr}.director-top>section:last-child,.director-bottom>section:last-child{grid-column:auto}.director-gauge,.director-bottom .director-family{grid-template-columns:minmax(110px,1.2fr) minmax(64px,1fr) 8ch;gap:8px}.director-pane>.scroll{overflow:auto}.director-pane>.scroll>table>thead>tr>th{top:var(--table-header-top,0px)}.panel-topbar .upd{display:none}.panel-header-actions a{display:none}.panel-crumb{font-size:11px;letter-spacing:.4px}.panel-header-actions button{font-size:11px;padding:5px 7px}.panel-statusbar>span:first-child{display:none}.panel-statusbar{justify-content:center;font-size:10px}.panel-statusbar #panel-definition-counts{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.benchmark-toolbar{gap:8px}.benchmark-filter{flex:1;min-width:135px}.benchmark-search{min-width:100%;flex-basis:100%}.benchmark-filter input,.benchmark-filter select{width:100%;min-width:0}.benchmark-pager{flex-direction:column;align-items:stretch;gap:8px}.benchmark-pager>div{justify-content:space-between}.page-intro h1{font-size:19px}.director-key-values code.director-clip{max-width:185px}}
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
  setText('sidebar-mode',readOnly===true?'RO':readOnly===false?'Interactive':'Mode unavailable');
  const mode=document.getElementById('sidebar-mode');if(mode)mode.title=readOnly===true?'Read-only evidence':readOnly===false?'Interactive source':'Read-only status unavailable';
  const selected=document.getElementById('sidebar-source');if(selected)selected.title=source?.id||'Source unavailable';
  setText('panel-source-cohort',benchmark?.coverage?.cohort_id||'Cohort unavailable');
  const journeys=benchmark?.journey_inventory,coverage=benchmark?.coverage,historical=coverage?.definitions_scope==='historical';
  setText('panel-definition-counts',(historical?count(coverage.defined_cases)+' selected · '+count(coverage.membership?.recovered_case_ids)+' saved IDs':count(coverage?.defined_cases)+' load cases')+' · '+(journeys?.availability==='available'?count(journeys.rows?.length):'unavailable')+' journeys · '+count(catalog?.inventory?.registered_checks)+' feature checks');
  const counts=document.getElementById('panel-definition-counts');if(counts)counts.title=historical?'Historical selection and recovered IDs; current definitions are separate. Not a passing-test total.':'Definition counts, not a combined passing-test total';
  document.querySelectorAll('a[data-h]').forEach(link=>{link.href='/'+(sourceId?'?source='+encodeURIComponent(sourceId):'')+link.dataset.h;});
  const loads=document.getElementById('ll');if(loads)loads.href='/loadlab'+(sourceId?'?source='+encodeURIComponent(sourceId):'');
 }
 function queryTests(query){const url=new URL('/',location.origin);if(sourceId)url.searchParams.set('source',sourceId);if(query)url.searchParams.set('test_query',query.slice(0,256));url.hash='tests';location.assign(url);}
 document.addEventListener('DOMContentLoaded',()=>{
  const header=document.querySelector('header.panel-topbar'),main=document.querySelector('main');
  let tableHeaderFrame=0;
  function syncTableHeaders(){
   tableHeaderFrame=0;
   const bottom=header?.getBoundingClientRect().bottom||0;
   document.querySelectorAll('.scroll').forEach(frame=>{
    if(frame.firstElementChild?.tagName!=='TABLE'||!frame.checkVisibility())return;
    const rect=frame.getBoundingClientRect();
    frame.style.setProperty('--table-header-top',Math.max(0,rect.bottom>bottom?bottom-rect.top:0)+'px');
   });
  }
  function queueTableHeaders(){if(!tableHeaderFrame)tableHeaderFrame=requestAnimationFrame(syncTableHeaders);}
  if(header){
   const updateHeaderOffset=()=>{
    document.documentElement.style.setProperty('--panel-sticky-top',Math.ceil(header.getBoundingClientRect().height)+'px');
    queueTableHeaders();
   };
   updateHeaderOffset();
   new ResizeObserver(updateHeaderOffset).observe(header);
  }
  window.addEventListener('scroll',queueTableHeaders,{passive:true});
  window.addEventListener('resize',queueTableHeaders);
  if(main)new MutationObserver(queueTableHeaders).observe(main,{childList:true,subtree:true});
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
  let paletteReturnFocus=null;
  function openPalette(){
   const fromDrawer=document.body.classList.contains('sidebar-open');
   paletteReturnFocus=fromDrawer?toggle:document.activeElement;
   if(fromDrawer)drawer(false,false);
   input.value='';paletteRows();dialog.showModal();input.focus();
  }
  dialog.addEventListener('keydown',event=>{if(event.key==='Escape'){event.preventDefault();event.stopPropagation();dialog.close();}});
  dialog.addEventListener('close',()=>{
   const target=paletteReturnFocus?.checkVisibility()?paletteReturnFocus:toggle?.checkVisibility()?toggle:document.getElementById('panel-jump');
   target?.focus({preventScroll:true});
  });
  document.getElementById('panel-jump')?.addEventListener('click',openPalette);document.getElementById('panel-command-close')?.addEventListener('click',()=>dialog.close());input.addEventListener('input',paletteRows);test.addEventListener('click',()=>queryTests(input.value));input.addEventListener('keydown',event=>{if(event.key==='Enter'){event.preventDefault();const first=items.querySelector('a');if(first)location.assign(first.href);else queryTests(input.value);}});
  document.getElementById('panel-refresh')?.addEventListener('click',async event=>{const button=event.currentTarget;button.disabled=true;button.textContent='Refreshing…';try{if(typeof tick==='function')await tick();if(!isLoad&&typeof loadInventory==='function')await loadInventory();}finally{button.disabled=false;button.textContent='Refresh evidence';}});
  document.addEventListener('keydown',event=>{
   if((event.metaKey||event.ctrlKey)&&event.key.toLowerCase()==='k'){event.preventDefault();if(!dialog.open)openPalette();return;}
   if(event.key==='Escape'&&document.body.classList.contains('sidebar-open')){event.preventDefault();drawer(false);return;}
   if(event.key==='Tab'&&document.body.classList.contains('sidebar-open')){const nodes=[...sidebar.querySelectorAll('a,button,summary')].filter(node=>node.checkVisibility());const first=nodes[0],last=nodes[nodes.length-1];if(event.shiftKey&&document.activeElement===first){event.preventDefault();last?.focus();}else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first?.focus();}}
   if(event.key==='/'&&!event.metaKey&&!event.ctrlKey&&!event.target.closest('input,textarea,select,[contenteditable]')){
    event.preventDefault();
    if(dialog.open){input.focus();return;}
    const query=document.querySelector('section.tab.on [data-benchmark-control=query]');
    if(query){if(document.body.classList.contains('sidebar-open'))drawer(false,false);query.focus();}else openPalette();
   }
  });
 });
 return {update};
})();
</script>"""


def inject(html):
    return (html.replace('__BENCHMAXXER_SIDEBAR__', SIDEBAR)
            .replace('</body>', FOOTER + '</body>', 1)
            .replace('</head>', STYLE + SCRIPT + '</head>', 1))
