#!/bin/bash
# swapx.sh <server> — replace the supervisor's display server on :1 with another one (prototype only).
#   xvfb | tiger | kasm   (each runs as the browser user, like the supervisor's Xvfb)
set -u
pkill -9 -f '^x11vnc' 2>/dev/null
# The display loop: the shell whose child is the X server (sh for the supervisor's, bash for this script's). Kill the loop, then the server.
for x in $(pgrep -x Xvfb) $(pgrep -f '^Xtigervnc|^Xvnc|^/usr/bin/Xvnc|^Xkasmvnc'); do
  pp=$(ps -o ppid= -p $x | tr -d ' ')
  # setpriv execs into the server, so its parent is the loop itself.
  [ -n "$pp" ] && case "$(cat /proc/$pp/comm 2>/dev/null)" in bash|sh|dash) true;; *) false;; esac && kill -9 $pp 2>/dev/null
  kill -9 $x 2>/dev/null
done
sleep 0.5
rm -f /tmp/.X11-unix/X1 /tmp/.X1-lock
AS="setpriv --reuid=kernel --regid=kernel --init-groups --"
case "$1" in
  xvfb)  CMD="Xvfb :1 -screen 0 1920x1080x24 -dpi 96 -ac -nolisten tcp" ;;
  tiger) CMD="Xtigervnc :1 -geometry 1920x1080 -depth 24 -dpi 96 -ac -nolisten tcp -rfbport 5901 -localhost -SecurityTypes None -AlwaysShared -FrameRate 60 ${TIGER_EXTRA:-}" ;;
  kasm)  mkdir -p /tmp/kasmhome && chown kernel:kernel /tmp/kasmhome
         CMD="Xvnc :1 -geometry 1920x1080 -depth 24 -dpi 96 -ac -nolisten tcp -interface 0.0.0.0 -websocketPort 6081 -rfbport 5902 -DisableBasicAuth -SecurityTypes None -AlwaysShared -sslOnly 0 -httpd /usr/share/kasmvnc/www -FrameRate 60 ${KASM_EXTRA:-}" ;;
esac
cd /tmp && HOME=/tmp/kasmhome setsid nohup bash -c "while :; do $AS $CMD; echo display-exited; rm -f /tmp/.X11-unix/X1 /tmp/.X1-lock; sleep 0.5; done" > /tmp/display-$1.log 2>&1 < /dev/null &
for i in $(seq 1 100); do [ -S /tmp/.X11-unix/X1 ] && break; sleep 0.1; done
# Chromium must come up on the new display after the window manager, or it is not maximized.
for i in $(seq 1 100); do DISPLAY=:1 timeout 2 xprop -root _NET_SUPPORTING_WM_CHECK 2>/dev/null | grep -q 'window id' && break; sleep 0.1; done
sleep 1
for d in /proc/[0-9]*; do case "$(cat $d/comm 2>/dev/null)" in chromium*|chrome*) kill -9 ${d#/proc/} 2>/dev/null;; esac; done
for i in $(seq 1 200); do g=$(DISPLAY=:1 timeout 2 xdotool search --onlyvisible --class chromium getwindowgeometry 2>/dev/null | grep Geometry | head -1); [ -n "$g" ] && break; sleep 0.1; done
sleep 2
pgrep -a -f '^(Xvfb|Xtigervnc|Xvnc) ' | cut -c1-200
echo "chromium window: $(DISPLAY=:1 timeout 2 xdotool search --onlyvisible --class chromium getwindowgeometry 2>/dev/null | grep Geometry | head -1)"

