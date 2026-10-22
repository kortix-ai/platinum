// A full streaming-suite verdict requires the production runtime floor.
// Do not honor the local-dev escape hatch when producing test evidence.
import { assertSupportedBunRuntime } from './bunRuntime';

assertSupportedBunRuntime(Bun.version, {});
