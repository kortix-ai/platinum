// The public build's stand-in for ./internal.ts (tsup.config.ts): no
// internal-only commands, examples or text. Keep this file free of anything
// that names them; test/public-build.test.ts checks the built bundle.
import type { InternalSurface } from './internal';

export const INTERNAL: InternalSurface | null = null;
