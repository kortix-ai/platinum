import { z } from 'zod';

// HTTP origin-form only: a path beginning with '/', no spaces/control bytes,
// and no fragment (fragments never reach the server and make health behavior
// misleading). Query strings and percent-encoding remain valid.
export const HealthPathZ = z.string().min(1).max(512).regex(
  /^\/[^\u0000-\u0020\u007f#]*$/u,
  'health_path must be an HTTP path beginning with / and contain no spaces, controls, or fragment',
);

// The health path is tenant-controlled. Keep it in argv and reference it only
// through quoted shell positional parameters; never interpolate it into the
// program passed to `sh -c`.
export function healthProbeCommand(port: number, rawPath: string): string[] {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid health probe port');
  const path = HealthPathZ.parse(rawPath.startsWith('/') ? rawPath : `/${rawPath}`);
  const script = [
    'port="$1"',
    'path="$2"',
    'url="http://127.0.0.1:${port}${path}"',
    'if command -v curl >/dev/null 2>&1; then',
    "  curl -sL --max-redirs 5 -o /dev/null -w '%{http_code}' --max-time 6 \"$url\" 2>/dev/null",
    'elif command -v wget >/dev/null 2>&1; then',
    "  wget -T 5 -S -q -O /dev/null \"$url\" 2>&1 | awk '/HTTP\\//{c=$2} END{print c}'",
    'else',
    '  exec 3<>"/dev/tcp/127.0.0.1/$port" 2>/dev/null &&',
    "  printf 'GET %s HTTP/1.0\\r\\nHost: 127.0.0.1\\r\\n\\r\\n' \"$path\" >&3 &&",
    "  head -1 <&3 | awk '{print $2}'",
    'fi 2>/dev/null || true',
  ].join('\n');
  return ['sh', '-c', script, 'platinum-health-probe', String(port), path];
}
