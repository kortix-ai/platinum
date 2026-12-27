// How an app is started with a command of its own (ReleaseConfig.start_cmd): by
// what starts it anyway, /sbin/pt-app (infra/scripts/template-from-docker.sh),
// in the image's WORKDIR, as the image's USER, with the image's environment
// under the app's. pt-app runs PT_APP_CMD in place of the image's own command,
// by handing `exec $PT_APP_CMD` to a shell. So the argv is written as that
// shell reads it back, word for word. Every image an app runs has a pt-app: the
// build refuses one that names no command, and one without a /bin/sh.

/** Every word in single quotes, where a shell reads nothing but the quote that ends them. */
export const ptAppCmd = (cmd: string[]): string => cmd.map((w) => `'${w.replaceAll("'", "'\\''")}'`).join(' ');
