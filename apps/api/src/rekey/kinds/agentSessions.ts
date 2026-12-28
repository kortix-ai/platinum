// What an agent session keeps: its own variables, and the two tokens of its worker. Each is sealed by itself, without
// anything of the row. The hash that a worker is looked up by is of the token and stays. A start that is under way
// compares the sealed variables of its row before and after (agents/service.ts markReady): it brings its worker up to
// date once more, and no other row is ever compared with this one.
import { agentSessions } from '../../agents/schema';
import type { EncryptedSecret } from '../../secrets';
import { kind } from '../rekey';

type Row = { env: EncryptedSecret | null; token: EncryptedSecret; preview: EncryptedSecret | null };
export default kind<Row>({
  name: 'agent-sessions', places: ['agent_sessions.env_enc', 'agent_sessions.worker_token_enc', 'agent_sessions.worker_preview_token_enc'],
  scope: 'global', table: agentSessions, id: agentSessions.id,
  columns: { env: agentSessions.envEnc, token: agentSessions.workerTokenEnc, preview: agentSessions.workerPreviewTokenEnc }, sealed: ['env', 'token', 'preview'],
  again: (row, again) => ({ env: row.env && again(row.env), token: again(row.token), preview: row.preview && again(row.preview) }),
});
