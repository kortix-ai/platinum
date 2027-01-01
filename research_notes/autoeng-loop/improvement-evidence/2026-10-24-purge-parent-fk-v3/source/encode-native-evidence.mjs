import {createHash} from 'node:crypto';
const [rawRoot,bundleRoot]=process.argv.slice(2);
if(!rawRoot||!bundleRoot)throw Error('Usage: encode-native-evidence.mjs RAW_ROOT BUNDLE_ROOT');
const sha=text=>createHash('sha256').update(text).digest('hex');
const values={};
function nativeRef(value){
 const compact=JSON.stringify(value);
 if(compact.length<256)return value;
 const hash=sha(compact);
 if(values[hash])return {$native_ref:hash};
 let encoded;
 if(Array.isArray(value))encoded=value.map(nativeRef);
 else if(value!==null&&typeof value==='object'){
  if(Object.hasOwn(value,'$native_ref'))throw Error('Reserved key in original native data');
  encoded=Object.fromEntries(Object.entries(value).map(([key,child])=>[key,nativeRef(child)]));
 }else encoded=value;
 values[hash]={kind:Array.isArray(value)?'array':typeof value,value:encoded};
 return {$native_ref:hash};
}
const manifest={encoding:'pt-native-json-cas-v1',scope:'Lossless native snapshots/rows/telemetry refs only. ALL individual writes, RETURNING/readbacks, deletion returns, endstates, ordinal/completion order and scalar timings remain directly readable.',nativeValueFile:'native-values.json',epochs:[],totalWrites:0,totalSamples:0};
for(const label of ['AA1','AA2','A1','B1','B2','A2']){
 const raw=await Bun.file(rawRoot+'/'+label+'.json').text();
 const epoch=JSON.parse(raw);
 if(JSON.stringify(epoch,null,2)!==raw)throw Error('Original is not byte-roundtrippable canonical JSON '+label);
 const rawSha256=sha(raw),rawBytes=Buffer.byteLength(raw);
 let writes=0;
 for(const trace of epoch.traces){
  writes+=trace.writes.length;
  trace.cloneSnapshot=nativeRef(trace.cloneSnapshot);
  for(const key of ['children','retained','audit'])trace.oracle[key]=nativeRef(trace.oracle[key]);
  trace.readOnlyWarmup.plan=nativeRef(trace.readOnlyWarmup.plan);
  for(const boundary of trace.telemetry)for(const key of ['database','producer','postgres'])boundary[key]=nativeRef(boundary[key]);
 }
 const file='epochs/'+label+'.json';
 await Bun.write(bundleRoot+'/'+file,JSON.stringify({encoding:manifest.encoding,rawFile:label+'.json',rawSha256,rawBytes,epoch},null,2));
 manifest.epochs.push({label,file,rawFile:label+'.json',rawSha256,rawBytes,writes,samples:epoch.traces.length});
 manifest.totalWrites+=writes;manifest.totalSamples+=epoch.traces.length;
}
await Bun.write(bundleRoot+'/native-values.json',JSON.stringify({encoding:manifest.encoding,hashMeaning:'SHA256 of exact JSON.stringify(nativeValue), preserving native strings, numbers and key order; nodes reference only other content-addressed native values.',values},null,2));
manifest.nativeValues=Object.keys(values).length;
manifest.nativeValueFileSha256=sha(await Bun.file(bundleRoot+'/native-values.json').text());
await Bun.write(bundleRoot+'/raw-reconstruction-manifest.json',JSON.stringify(manifest,null,2));
console.log(JSON.stringify({samples:manifest.totalSamples,writes:manifest.totalWrites,nativeValues:manifest.nativeValues,originalEpochBytes:manifest.epochs.reduce((n,e)=>n+e.rawBytes,0)}));
