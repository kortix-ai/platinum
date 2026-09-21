// Read from the manifest so a release bump can never leave `pt --version` and
// the User-Agent reporting the previous release.
import { version } from '../package.json';

export const VERSION: string = version;
