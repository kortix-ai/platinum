// Volumes are available exactly when the control plane has object storage
// (PT_S3_*, config.ts volumesAvailable). Tests that drive the volume routes
// without touching the bucket configure a placeholder one: nothing listens on
// its endpoint, so a stray object call fails at once instead of reaching a
// real store. A bucket the test or its environment already set is kept.
import { afterAll, beforeAll } from 'bun:test';

const KEYS = ['PT_S3_BUCKET', 'PT_S3_ENDPOINT', 'PT_S3_ACCESS_KEY', 'PT_S3_SECRET_KEY'] as const;

function snapshot(): () => void {
  const before = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  return () => {
    for (const k of KEYS) {
      if (before[k] === undefined) delete process.env[k];
      else process.env[k] = before[k];
    }
  };
}

/** Configure a placeholder bucket where none is set; returns a restore. */
export function useFakeObjectStorage(): () => void {
  const restore = snapshot();
  process.env.PT_S3_BUCKET ??= 'pt-test';
  process.env.PT_S3_ENDPOINT ??= 'http://127.0.0.1:1';
  process.env.PT_S3_ACCESS_KEY ??= 'test';
  process.env.PT_S3_SECRET_KEY ??= 'test';
  return restore;
}

/** Remove the bucket configuration; returns a restore. */
export function withoutObjectStorage(): () => void {
  const restore = snapshot();
  for (const k of KEYS) delete process.env[k];
  return restore;
}

/** useFakeObjectStorage for every test in the calling file. */
export function objectStorageForFile(): void {
  let restore: (() => void) | null = null;
  beforeAll(() => { restore = useFakeObjectStorage(); });
  afterAll(() => { restore?.(); });
}
