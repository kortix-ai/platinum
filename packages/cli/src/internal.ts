// The internal-only part of the `pt` CLI — everything PTXP — behind one import: `pt box`, `pt local`,
// `pt admin ptxp`, the bare-`ptxp` onboarding and the `ptxp login` check. Also `pt agent` (agent runs)
// and `pt managed` (hosted agents), hidden until their features are on for everyone.
//
// PTXP is an internal beta. The PUBLIC build (`bun run build`, what npm gets)
// resolves this module to ./internal.public.ts instead (tsup.config.ts), so
// no PTXP code or text is in the published package; test/public-build.test.ts
// fails if any is. Internal builds (`bun run build:internal`, `bun src/main.ts`)
// get this file. Nothing outside this file and commands/box may import PTXP code.
import type { CommandDef } from 'citty';
import { agentCommand } from './commands/agent';
import { managedCommand } from './commands/managed';
import { boxCommand } from './commands/box';
import { localCommand } from './commands/box/link/local';
import { adminCommand } from './commands/box/admin';
import type { Ctx } from './context';

export type InternalSurface = {
  commands: Record<string, CommandDef<any>>;
  examples: Record<string, [string, string][]>;
  rootExample: [string, string];
  rootHint: string;
  /** Under ptxp, `pt box` is the top level: its usage text names it that way. */
  renameUsage: ((text: string) => string) | null;
  /** A namespace typed alone runs this subcommand (`pt box` is the box status). */
  bareDefaults: Record<string, string>;
  /** A bare `ptxp` typed by a person: onboarding. */
  experience: boolean;
  runExperience(): Promise<void>;
  /** `ptxp login`: refuse a key whose org has no PTXP, before it is stored. */
  checkLogin(me: unknown): Promise<void>;
};

const ptxpProgram = () => process.env.PT_PROGRAM === 'ptxp';

export const INTERNAL: InternalSurface | null = {
  commands: { box: boxCommand, local: localCommand, admin: adminCommand, agent: agentCommand, managed: managedCommand },
  examples: {
    'pt box': [
      ['ptxp', 'onboarding: agents, logins, configs and repos onto your box'],
      ['ptxp attach', 'this terminal, on your box'],
      ['ptxp fork main exp', 'a second box with the same home, instantly'],
      ['ptxp scale 5', 'five forks of main'],
      ['ptxp resize main --cpu 8 --ram 16384', 'a bigger box'],
      ['ptxp local cp mac:~/Downloads/a.csv .', 'on a box: a file from your computer'],
      ['ptxp doctor', 'check everything you moved works'],
    ],
    'pt managed': [
      ['pt managed create coder --model anthropic/claude-opus-5-5 --secret anthropic', 'an agent on your model key (pt secret create)'],
      ['pt managed connect coder linear https://mcp.linear.app/mcp --secret linear', 'give it a connector'],
      ['pt managed chat coder', 'talk to it'],
      ['pt managed chat coder -m "Fix the failing test" --yes', 'one message, for a script'],
    ],
    'pt admin ptxp': [
      ['pt admin ptxp list', 'orgs with PTXP on (PT_ADMIN_TOKEN, --api-url for the lane)'],
      ['pt admin ptxp enable tester@kortix.ai', 'on for that member\'s org (or an org id / slug)'],
      ['pt admin ptxp enable acme --external', 'an org that is not internal: an external beta'],
      ['pt admin ptxp disable org_…', 'off again'],
    ],
  },
  rootExample: ['ptxp', 'the Platinum Experience: move your development onto a cloud box'],
  rootHint: 'Cloud-first development? Run ptxp',
  bareDefaults: { box: 'status' },
  renameUsage: ptxpProgram() ? (x) => x.replace(/pt box\b/g, 'ptxp') : null,
  experience: process.env.PT_EXPERIENCE === '1',
  async runExperience() {
    const { resolveCtx } = await import('./context');
    const { getToken } = await import('./auth');
    const { interactiveOnboarding, BANNER } = await import('./commands/box/onboard');
    let ctx: Ctx = resolveCtx({}, false);
    if (!getToken(ctx.profile)) {
      process.stderr.write(BANNER + '\n  first, sign in to Platinum.\n\n');
      const { performLogin } = await import('./commands/login');
      await performLogin(ctx, {});
      ctx = resolveCtx({}, true);
    }
    // Before onboarding reads or creates anything: PTXP is only for an org that has it.
    const { requirePtxp } = await import('./commands/box/gate');
    await requirePtxp(ctx);
    await interactiveOnboarding(ctx);
  },
  async checkLogin(me) {
    if (!ptxpProgram()) return;
    const { ptxpEnabled, ptxpUnavailable } = await import('./commands/box/gate');
    if (!ptxpEnabled(me)) throw ptxpUnavailable(me, 'nothing was saved');
  },
};
