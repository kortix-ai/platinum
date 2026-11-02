import { resolve } from 'node:path';
import { assertSupportedBunRuntime } from '../apps/api/src/bunRuntime';

// These real streaming fixtures cannot certify a below-floor runtime, even
// when the local development escape hatch is enabled.
assertSupportedBunRuntime(Bun.version, {});

const root = resolve(import.meta.dir, '..');
for (const file of [
  'sandboxProxy.idle.int.test.ts',
  'responseStream.test.ts',
  'responseStream.stall.int.test.ts',
  'sandboxProxy.stall.int.test.ts',
  'sandboxProxy.admission.test.ts',
]) {
  // Route mocks and socket state belong to each fixture, not another file's
  // module cache. Keep the same verified runtime in every child.
  const child = Bun.spawnSync([process.execPath, '--no-env-file', 'test', `apps/api/src/${file}`], {
    cwd: root, stdin: 'inherit', stdout: 'inherit', stderr: 'inherit',
  });
  if (child.exitCode !== 0) process.exit(child.exitCode || 1);
}
