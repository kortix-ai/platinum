// The port a Dockerfile names, for an app whose owner gave none (takesPort).
//
// It is read from what the build printed: the builder says each step as it
// begins, `[2/2] STEP 3/6: EXPOSE 80/tcp 443`, also one it has in its cache. So it
// is the Dockerfile that was built, at the commit that was built, and nobody has
// to read the repository again.
const EXPOSE = /^(?:\[\d+\/\d+\] )?STEP \d+\/\d+: EXPOSE[ \t]+(.+)$/gim;
/** `80`, `80/tcp`, or the first of `3000-3010`. Not UDP, which no visitor comes by, nor a variable: its value is not said. */
const PORT = /^(\d{1,5})(?:-\d+)?(?:\/tcp)?$/i;

/**
 * Whether the app has the port that its Dockerfile names: while the one it has is the one it was given that way. A
 * control plane from before the column sets a port and leaves the column as it was, and that port is the owner's too.
 */
export const takesPort = (a: { port: number; portTaken: number | null }): boolean => a.portTaken === a.port;

/** The ports of each EXPOSE that names one, in order. */
const exposed = (buildLog: string): number[][] => [...buildLog.matchAll(EXPOSE)]
  .map((m) => m[1]!.trim().split(/\s+/).flatMap((word) => { const n = Number(PORT.exec(word)?.[1]); return n >= 1 && n <= 65535 ? [n] : []; }))
  .filter((ports) => ports.length > 0);

/**
 * The port to give the app, and the line of its log that says so; null when the Dockerfile names none. Of several it is
 * the first of the last EXPOSE: the last stage is what runs, and `platinum app deploy` takes the same one from a folder.
 * Not one of `beside`: those the app has beside its main one, each at an address of its own.
 */
export function exposedPort(buildLog: string, beside: number[] = []): { port: number; said: string } | null {
  const all = exposed(buildLog).map((ports) => ports.filter((p) => !beside.includes(p))).filter((ports) => ports.length > 0), port = all.at(-1)?.[0];
  if (port === undefined) return null;
  const others = [...new Set(all.flat())].filter((p) => p !== port);
  const why = others.length ? `from the last EXPOSE in its Dockerfile, which also names ${others.slice(0, 5).join(', ')}${others.length > 5 ? ' and more' : ''}` : `from EXPOSE in its Dockerfile`;
  return { port, said: `\n[platinum] The app's port is ${port}, ${why}. To use another one, set the port in the app's settings.\n` };
}
