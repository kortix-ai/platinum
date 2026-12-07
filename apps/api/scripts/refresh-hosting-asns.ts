// Regenerates src/data/hostingAsns.ts from brianhama/bad-asn-list (MIT) at one commit:
//   bun scripts/refresh-hosting-asns.ts <commit sha>
// Fetched once, by hand, at the commit named: nothing reads the list's site at run time. Review the diff (an ASN
// that a consumer ISP announces must never be in it: the exit check would pass over its exits) and the licence.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const commit = process.argv[2];
if (!commit || !/^[0-9a-f]{7,40}$/.test(commit)) { console.error('usage: bun scripts/refresh-hosting-asns.ts <commit sha>'); process.exit(2); }
const base = `https://raw.githubusercontent.com/brianhama/bad-asn-list/${commit}`;
const get = async (path: string) => { const r = await fetch(`${base}/${path}`); if (!r.ok) throw new Error(`${path}: ${r.status}`); return r.text(); };
const [csv, licence] = await Promise.all([get('bad-asn-list.csv'), get('LICENSE')]);
if (!/^MIT License/.test(licence)) throw new Error('the list is no longer MIT-licensed: read its licence before vendoring it');
const asns = [...new Set(csv.split('\n').slice(1).map((l) => /^(\d{1,10}),/.exec(l)?.[1]).filter(Boolean).map(Number))].sort((a, b) => a - b);
if (asns.length < 100) throw new Error(`only ${asns.length} ASNs parsed: the file's shape changed`);
const day = new Date().toISOString().slice(0, 10);
const notice = licence.trim().split('\n').map((l) => `// ${l}`.trimEnd()).join('\n');
const lines: string[] = [];
for (let i = 0; i < asns.length; i += 12) lines.push(`  ${asns.slice(i, i + 12).join(', ')},`);
writeFileSync(join(import.meta.dir, '../src/data/hostingAsns.ts'), `// Hosting, datacenter and anonymizing networks by AS number (browsers/exitQuality.ts): a managed residential exit
// announced from one of them is not a consumer line, and the exit check passes it over where the filter is on.
//
// Source: https://github.com/brianhama/bad-asn-list bad-asn-list.csv, commit ${commit.slice(0, 12)}, fetched ${day},
//         ${asns.length} ASNs.
// Refresh: bun apps/api/scripts/refresh-hosting-asns.ts <commit> (rewrites this file; the seed from our own
//          measurements is in browsers/exitQuality.ts and is kept).
// License of the list (MIT), as it requires:
${notice}
/* eslint-disable */
export const HOSTING_ASNS_SOURCE = { list: 'brianhama/bad-asn-list', commit: '${commit.slice(0, 12)}', fetched: '${day}', count: ${asns.length} } as const;
export const LISTED_HOSTING_ASNS: readonly number[] = [
${lines.join('\n')}
];
`);
console.log(`wrote ${asns.length} ASNs from ${commit.slice(0, 12)}`);
