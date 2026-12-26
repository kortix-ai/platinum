// A git access token as a request names it: an app's own, a saved connection's, a template build's.
import { z } from 'zod';

/**
 * The longest one taken. An installation token of a GitHub App has been about 520 characters since October 2026, and
 * other git servers accept JWTs that are longer still. The build host sends it as one Authorization header, in base64:
 * 4096 make 5.5 KB of that, under the 8 KB many servers stop at. Its log redaction holds back more than that
 * (host-agent buildio.go redactCarryBytes).
 */
export const GIT_TOKEN_MAX_CHARS = 4096;

export const gitTokenField = () => z.string().min(1).max(GIT_TOKEN_MAX_CHARS, `a git access token has at most ${GIT_TOKEN_MAX_CHARS} characters`);
