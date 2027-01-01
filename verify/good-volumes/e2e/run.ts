// Entry point: bun verify/good-volumes/e2e/run.ts [--list] [--only c01,rw-swarm] [--skip slow,chaos] [--bail]
import { apiScenarios } from './scenarios/api';
import { chaosScenarios } from './scenarios/chaos';
import { clientScenarios } from './scenarios/clients';
import { contractScenarios } from './scenarios/contract';
import { driveScenarios } from './scenarios/drive';
import { drive2Scenarios } from './scenarios/drive2';
import { perfScenarios } from './scenarios/perf';
import { realWorldScenarios } from './scenarios/realworld';
import { lifecycleScenarios } from './scenarios/lifecycle';
import { redteamScenarios } from './scenarios/redteam';
import { rebuildScenarios } from './scenarios/rebuild';
import { uploadScenarios } from './scenarios/uploads';
import { runScenarios } from './lib/harness';
import { driveRoScenarios } from './scenarios/drive-ro';
import { driveLogBenchScenarios } from './scenarios/drivelog-bench';

const all = [...apiScenarios, ...contractScenarios, ...driveScenarios, ...drive2Scenarios, ...chaosScenarios, ...perfScenarios, ...rebuildScenarios, ...realWorldScenarios, ...redteamScenarios]
  .sort((a, b) => (a.id < b.id ? -1 : 1));
all.push(...driveRoScenarios);
all.sort((a, b) => (a.id < b.id ? -1 : 1));

const args = process.argv.slice(2);
const opt = (name: string) => { const i = args.indexOf(name); return i >= 0 ? (args[i + 1] ?? '').split(',').filter(Boolean) : undefined; };
all.push(...uploadScenarios);
all.push(...clientScenarios);

all.push(...lifecycleScenarios);
all.push(...driveLogBenchScenarios);

if (args.includes('--list')) {
  for (const s of all) console.log(`${s.id.padEnd(26)} [${s.tags.join(',')}]${s.minHosts ? ` hosts>=${s.minHosts}` : ''}  ${s.title}`);
  process.exit(0);
}

const ok = await runScenarios(all, { only: opt('--only'), skipTags: opt('--skip') ?? (process.env.GV_SLOW ? [] : ['slow', 'chaos']), bail: args.includes('--bail') });
process.exit(ok ? 0 : 1);
