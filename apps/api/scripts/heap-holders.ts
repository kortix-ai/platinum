// bun scripts/heap-holders.ts <snapshot.json>  — who holds the byte arrays.
import { analyzeHolders, formatHolders } from '../src/heapHolders';
const file = process.argv[2];
if (!file) { console.error('usage: bun scripts/heap-holders.ts <heap-snapshot.json>'); process.exit(2); }
const snap = JSON.parse(await Bun.file(file).text());
console.log(formatHolders(analyzeHolders(snap)));
