// The desktop template (pt-desktop): a Linux desktop a computer-use model can
// drive through POST /v1/sandboxes/:id/computer/* (computer/actions.ts).
//
// What runs: an X server on DESKTOP_DISPLAY (Xtigervnc, the display server the
// headful browser uses, with no VNC listener of its own: -rfbport -1 and no unix
// socket), openbox as window manager, tint2 as taskbar with a terminal (xterm) and a
// browser (Chromium) on it, all as the unprivileged desktop user. The tools the
// control plane runs through exec: xdotool for input, scrot for screenshots.
//
// Built like the browser templates (browsers/image.ts): a spec build
// (POST /v1/templates/from-spec) of a pinned image plus steps, its name carrying
// nothing but the recipe. DESKTOP_TEMPLATE_BUILD is the body an admin posts to make
// it global (scripts/desktop-template.ts); without `global` any org can build the
// same recipe as its own template.
//
// The screen size is read at boot from PT_DESKTOP_RESOLUTION (create-time env,
// "<width>x<height>", default 1280x800: what computer-use models are trained on and
// what keeps a PNG small), bounded to DESKTOP_MIN..DESKTOP_MAX. Not a stateful
// template: the display starts at boot, after the create's env is in place.

import { DESKTOP_DISPLAY, DESKTOP_READY, DESKTOP_RUN_DIR, DESKTOP_TEMPLATE_NAME } from './actions';

/** Debian 12 (bookworm) slim, by digest (pulled 2026-12-07). */
const DESKTOP_BASE_IMAGE = 'docker.io/library/debian@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e';

export const DESKTOP_DEFAULT = { width: 1280, height: 800 } as const;
export const DESKTOP_MIN = { width: 640, height: 480 } as const;
export const DESKTOP_MAX = { width: 3840, height: 2160 } as const;
export const DESKTOP_RESOLUTION_ENV = 'PT_DESKTOP_RESOLUTION';
/** The desktop's user: uid 1000, passwordless sudo (the sandbox is its owner's either way). */
export const DESKTOP_USER = 'user';

export const DESKTOP_PACKAGES = [
  // display, window manager, taskbar, root window colour
  'tigervnc-standalone-server', 'openbox', 'tint2', 'x11-xserver-utils',
  // what the control plane runs: input, screenshots, and xprop/xwininfo for debugging
  'xdotool', 'scrot', 'x11-utils',
  // apps: a terminal and a browser (with its setuid sandbox helper)
  'xterm', 'chromium', 'chromium-sandbox',
  // fonts, certificates, sudo, a D-Bus session for desktop apps
  'fonts-dejavu-core', 'fonts-liberation2', 'fonts-noto-color-emoji', 'fonts-noto-cjk', 'ca-certificates', 'sudo', 'dbus-x11',
] as const;

const SESSION_PATH = '/usr/local/bin/pt-desktop-session';
const TINT2RC = '/etc/xdg/tint2/tint2rc';
const X_N = DESKTOP_DISPLAY.slice(1);

/**
 * The session supervisor: the entrypoint execs it as root (pt-app). Starts the X
 * server, then openbox and tint2 once it is up, each as the desktop user and each
 * started again if it exits. Logs go to the app log (/var/log/pt-app.log).
 */
export const DESKTOP_SESSION = `#!/bin/sh
# pt-desktop session: X server, window manager and taskbar, kept running.
U=${DESKTOP_USER} X=/tmp/.X11-unix
R=\${${DESKTOP_RESOLUTION_ENV}:-${DESKTOP_DEFAULT.width}x${DESKTOP_DEFAULT.height}}
W=\${R%%x*} H=\${R#*x}
case "$W:$H" in *[!0-9:]*|:*|*:) W=0 H=0;; esac
if [ "$W" -lt ${DESKTOP_MIN.width} ] || [ "$W" -gt ${DESKTOP_MAX.width} ] || [ "$H" -lt ${DESKTOP_MIN.height} ] || [ "$H" -gt ${DESKTOP_MAX.height} ]; then
  echo "[pt-desktop] ${DESKTOP_RESOLUTION_ENV}=$R is not WIDTHxHEIGHT within ${DESKTOP_MIN.width}x${DESKTOP_MIN.height}..${DESKTOP_MAX.width}x${DESKTOP_MAX.height}; using ${DESKTOP_DEFAULT.width}x${DESKTOP_DEFAULT.height}"
  W=${DESKTOP_DEFAULT.width} H=${DESKTOP_DEFAULT.height}
fi
as_user() { setpriv --reuid=$U --regid=$U --init-groups env HOME=/home/$U USER=$U LOGNAME=$U SHELL=/bin/bash DISPLAY=${DESKTOP_DISPLAY} "$@"; }
wait_x() { until [ -S $X/X${X_N} ]; do sleep 0.1; done; }
mkdir -p -m 1777 $X && rm -rf ${DESKTOP_RUN_DIR} && mkdir -p -m 755 ${DESKTOP_RUN_DIR}
(while :; do
  rm -f ${DESKTOP_READY} $X/X${X_N} /tmp/.X${X_N}-lock
  as_user Xtigervnc ${DESKTOP_DISPLAY} -geometry \${W}x\${H} -depth 24 -dpi 96 -ac -nolisten tcp -rfbport -1 -SecurityTypes None -desktop desktop
  echo "[pt-desktop] the display server exited ($?); starting it again"; sleep 1
done) &
(while :; do
  wait_x; as_user xsetroot -solid '#2e4a62'
  as_user openbox --sm-disable
  echo "[pt-desktop] the window manager exited ($?); starting it again"; sleep 1
done) &
(while :; do
  wait_x; as_user tint2
  echo "[pt-desktop] the taskbar exited ($?); starting it again"; sleep 1
done) &
wait_x && echo "[pt-desktop] display ${DESKTOP_DISPLAY} up at \${W}x\${H}"
# Ready once the window manager answers and the taskbar is mapped, plus a second for
# the taskbar's launchers: computer/actions.ts waits for this mark before any action.
# A new display server takes the mark away, and it is set again for that one.
while :; do
wait_x; n=0
until { as_user xprop -root _NET_SUPPORTING_WM_CHECK 2>/dev/null | grep -q 'window id'; } && as_user xdotool search --onlyvisible --class tint2 >/dev/null 2>&1 || [ $n -ge 300 ]; do sleep 0.1; n=$((n + 1)); done
sleep 1; : >${DESKTOP_READY}; echo "[pt-desktop] ready"
while [ -f ${DESKTOP_READY} ]; do sleep 2; done
done
`;

const b64 = (s: string) => Buffer.from(s).toString('base64');

const DESKTOP_STEPS = [
  {
    op: 'run',
    cmd: 'export DEBIAN_FRONTEND=noninteractive && apt-get -o Acquire::Retries=5 update && '
      + `apt-get -o Acquire::Retries=5 install -y --no-install-recommends ${DESKTOP_PACKAGES.join(' ')} && `
      + 'apt-get clean && rm -rf /var/lib/apt/lists/* && '
      + `useradd -m -u 1000 -s /bin/bash ${DESKTOP_USER} && echo '${DESKTOP_USER} ALL=(ALL) NOPASSWD:ALL' >/etc/sudoers.d/${DESKTOP_USER} && chmod 440 /etc/sudoers.d/${DESKTOP_USER} && `
      // The taskbar's launchers: the terminal and the browser this image has.
      + `sed -i '/^launcher_item_app/d' ${TINT2RC} && printf 'launcher_item_app = debian-xterm.desktop\\nlauncher_item_app = chromium.desktop\\n' >>${TINT2RC} && `
      // Chromium without its first-run page or a keyring prompt.
      + `echo 'export CHROMIUM_FLAGS="$CHROMIUM_FLAGS --no-first-run --no-default-browser-check --password-store=basic"' >/etc/chromium.d/pt-desktop`,
  },
  { op: 'copy', content_b64: b64(DESKTOP_SESSION), dst: SESSION_PATH, mode: '755' },
] as const;

/** The size a desktop sandbox gets by default: Chromium and the display fit in 2 GiB. */
export const DESKTOP_SANDBOX = { cpu: 2, ram_mb: 2048, disk_gb: 10 } as const;

const DESKTOP_RECIPE = {
  base_image: DESKTOP_BASE_IMAGE,
  steps: DESKTOP_STEPS,
  entrypoint: `exec ${SESSION_PATH}`,
  default_cpu: DESKTOP_SANDBOX.cpu,
  default_ram_mb: DESKTOP_SANDBOX.ram_mb,
  default_disk_gb: DESKTOP_SANDBOX.disk_gb,
  size_mb: 4096,
} as const;

/** Body for POST /v1/templates/from-spec. `global: true` is an admin's; drop it (and pick
 *  another name) to build the same recipe as an org's own template. */
export const DESKTOP_TEMPLATE_BUILD = { global: true, name: DESKTOP_TEMPLATE_NAME, ...DESKTOP_RECIPE } as const;
