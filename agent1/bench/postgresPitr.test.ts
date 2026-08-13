import { expect, test } from 'bun:test';
import { runPostgresPitr } from './postgresPitr';

test('PostgreSQL PITR fault injector is agent1-only', async () => {
  await expect(runPostgresPitr('dev')).rejects.toThrow('agent1-only');
});
