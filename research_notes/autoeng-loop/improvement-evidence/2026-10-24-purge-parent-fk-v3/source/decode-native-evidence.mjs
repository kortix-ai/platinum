import {createHash} from 'node:crypto';
const [bundleRoot,outputRoot]=process.argv.slice(2);
if(!bundleRoot||!outputRoot)throw Error('Usage: decode-native-evidence.mjs BUNDLE_ROOT OUTPUT_ROOT');
const sha=text=>createHash('sha256').update(text).digest('hex');
const manifest=await Bun.file(bundleRoot+'/raw-reconstruction-manifest.json').json();
const storeText=await Bun.file(bundleRoot+'/'+manifest.nativeValueFile).text();
if(sha(storeText)!==manifest.nativeValueFileSha256)throw Error('Native store file hash mismatch');
const store=JSON.parse(storeText).values,cache=new Map(),active=new Set();
function expand(value){
 if(Array.isArray(value))return value.map(expand);
 if(value===null||typeof value!=='object')return value;
 if(Object.keys(value).length===1&&typeof value.$native_ref==='string'){
  const hash=value.$native_ref;
  if(cache.has(hash))return cache.get(hash);
  if(active.has(hash)||!Object.hasOwn(store,hash))throw Error('Missing/cyclic native reference '+hash);
  active.add(hash);
  const node=store[hash],decoded=expand(node.value);
  if(sha(JSON.stringify(decoded))!==hash)throw Error('Expanded native value hash mismatch '+hash);
  active.delete(hash);cache.set(hash,decoded);return decoded;
 }
 return Object.fromEntries(Object.entries(value).map(([key,child])=>[key,expand(child)]));
}
const results=[];
for(const entry of manifest.epochs){
 const encoded=await Bun.file(bundleRoot+'/'+entry.file).json();
 const decoded=expand(encoded.epoch),text=JSON.stringify(decoded,null,2),actualSha256=sha(text),bytes=Buffer.byteLength(text);
 if(actualSha256!==entry.rawSha256||bytes!==entry.rawBytes)throw Error('Original raw byte reconstruction failed '+entry.label);
 await Bun.write(outputRoot+'/'+entry.rawFile,text);
 results.push({label:entry.label,rawSha256:actualSha256,rawBytes:bytes,exactOriginalBytes:true,samples:decoded.traces.length,writes:decoded.traces.reduce((n,t)=>n+t.writes.length,0)});
}
await Bun.write(outputRoot+'/roundtrip-result.json',JSON.stringify({encoding:manifest.encoding,nativeValuesVerified:cache.size,results,totalSamples:results.reduce((n,r)=>n+r.samples,0),totalWrites:results.reduce((n,r)=>n+r.writes,0)},null,2));
console.log(JSON.stringify({allRawEpochHashesMatch:true,samples:results.reduce((n,r)=>n+r.samples,0),writes:results.reduce((n,r)=>n+r.writes,0),nativeValuesVerified:cache.size}));
