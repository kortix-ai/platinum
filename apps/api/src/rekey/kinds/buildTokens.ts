// The repository token of a build, sealed in its command for a host that asks for it when the build starts (buildToken.ts).
// It goes with the build's end, but a build that waits for a host has no end that is certain, and one that is tried again
// takes the sealed value along. An ended build of an app has it until its log is masked by it.
import { sql } from 'drizzle-orm';
import { BUILD_GATED_OPS_LITERAL_SQL } from '../../buildOps';
import { hostCommands as t } from '../../db/schema';
import type { EncryptedSecret } from '../../secrets';
import { kind } from '../rekey';

type Payload = { tokenSealed: EncryptedSecret };
export default kind<{ payload: Payload }>({
  name: 'build-tokens', places: ['host_commands.payload'], scope: 'regional', table: t, id: t.id,
  only: sql`${t.op} IN ${BUILD_GATED_OPS_LITERAL_SQL} AND ${t.payload} ? 'tokenSealed'`,
  columns: { payload: t.payload }, sealed: ['payload'],
  again: ({ payload }, again) => ({ payload: { ...payload, tokenSealed: again(payload.tokenSealed) } }),
});
