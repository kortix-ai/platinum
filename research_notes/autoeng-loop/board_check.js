// Execute the board script, then check operational-health freshness and count boundaries.
// Exit on an exception or unsupported evidence being promoted to current health.
// Usage: node board_check.js <data.json> <page.js>
const fs = require('fs');
const data = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
// the Findings tab reads findings.json on every request; a captured payload without it gets the file next to this check
if (!data.findings && Object.keys(data).length) { try { data.findings = JSON.parse(fs.readFileSync(require('path').join(__dirname, 'findings.json'), 'utf8')); } catch (e) {} }
const els = {};
const mk = (id) => els[id] || (els[id] = { id, innerHTML: '', textContent: '', style: {}, classList: { add() {}, remove() {}, toggle() {} },
  setAttribute() {}, removeAttribute() {}, getAttribute() { return null; }, appendChild() {}, contains: () => false, querySelector: () => mk(id + '>q'), querySelectorAll: () => [], addEventListener() {} });
global.document = { getElementById: mk, querySelector: (s) => mk(s), querySelectorAll: () => [], createElement: (t) => mk('new-' + t), addEventListener() {}, body: mk('body') };
global.window = global; global.location = { search: '?t=x', hash: '' };
global.addEventListener = () => {};
global.history = { replaceState() {} };
global.localStorage = { getItem: () => null, setItem() {} };
global.fetch = async () => ({ json: async () => data, ok: true });
global.setInterval = () => 0; global.setTimeout = () => 0;
let src = fs.readFileSync(process.argv[3], 'utf8');
src += '\n;globalThis.__tick = (typeof tick === "function") ? tick : null; globalThis.__health = {productionHealth,smokeHealth,runTimestamp};';
try { eval(src); } catch (e) { console.log('EVAL ERROR', e && e.stack); process.exit(1); }
(async () => {
  try { await globalThis.__tick(); } catch (e) { console.log('TICK ERROR', e && e.stack); process.exit(1); }
  const bad = [];
  const need = (ok, what) => { if (!ok) bad.push(what); };
  const H=globalThis.__health,now=Date.UTC(2026,0,1,12)/1000;
  const snapshot=(changes={})=>({ts:now,hours:24,failures:{failed:0,total:1000},...changes});
  need(H.productionHealth(snapshot(),now).healthy,'fresh observed failure rate lost its passing state');
  need(H.productionHealth(snapshot({ts:now-180*60}),now).healthy,'snapshot freshness boundary rejected');
  const stale=H.productionHealth(snapshot({ts:now-180*60-1}),now);
  need(!stale.healthy&&stale.ratePct===0,'stale zero-failure snapshot became healthy or lost its historical rate');
  const emptyRate=H.productionHealth(snapshot({failures:{failed:0,total:0}}),now);
  need(!emptyRate.healthy&&emptyRate.ratePct===null,'empty failure population became a zero-percent health pass');
  for(const changes of [{ts:null},{ts:now+1},{ts:'unknown'},{hours:null},{failures:{failed:1,total:0}},{failures:{failed:'0',total:1000}},{failures:{failed:false,total:1000}},{failures:{failed:0,total:2.5}}])
    need(!H.productionHealth(snapshot(changes),now).healthy,'unsupported snapshot evidence became healthy: '+JSON.stringify(changes));
  const smoke=(age=0,changes={})=>({run:new Date((now-age*60)*1000).toISOString().replace(/[-:]/g,'').slice(0,15)+'-fixture',pass:5,fail:0,error:0,skip:0,...changes});
  const pair=(quick=smoke(),journey=smoke(0,{pass:10}))=>({prod:quick,'prod-journey':journey});
  need(H.smokeHealth(pair(),now).healthy,'fresh complete smoke evidence rejected');
  need(H.smokeHealth(pair(smoke(45),smoke(150)),now).healthy,'per-target smoke freshness boundary rejected');
  need(!H.smokeHealth(pair(smoke(46),smoke(1)),now).healthy,'fresh journey hid stale quick smoke');
  need(!H.smokeHealth(pair(smoke(1),smoke(151)),now).healthy,'fresh quick smoke hid stale journey');
  need(H.smokeHealth(pair(smoke(1),smoke(120)),now).oldestMinutes===120,'summary age selected the newest required report');
  need(!H.smokeHealth({prod:smoke()},now).healthy,'missing required smoke target became passing');
  for(const row of [smoke(0,{skip:1}),smoke(0,{pass:0}),smoke(0,{run:''}),smoke(-1),smoke(0,{run:'20251232T120000-invalid'}),smoke(0,{pass:'5'}),smoke(0,{error:1}),smoke(0,{pass:Number.MAX_SAFE_INTEGER,error:1})])
    need(!H.smokeHealth(pair(row),now).healthy,'incomplete or invalid smoke evidence became healthy: '+JSON.stringify(row));
  const overflow=H.smokeHealth(pair(smoke(0,{pass:Number.MAX_SAFE_INTEGER}),smoke(0,{pass:Number.MAX_SAFE_INTEGER})),now);
  need(!overflow.healthy&&overflow.total===null,'unsafe aggregate probe count became a health pass');
  if (bad.length) { console.log('PANEL SMOKE FAILED:', bad.slice(0, 20).join('; ')); process.exit(1); }
  console.log('Health evidence freshness and count-boundary checks passed');
})();
