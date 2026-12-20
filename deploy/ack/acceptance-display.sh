#!/usr/bin/env bash
# Runs inside one employee's disposable browser Pod.
set -euo pipefail
umask 077
cd /workspace
if [[ ${1:-} == close-viewer ]]; then
  touch /workspace/inputs/signed-in
  for _ in {1..35}; do
    if ! (echo >/dev/tcp/127.0.0.1/5900) 2>/dev/null && ! (echo >/dev/tcp/127.0.0.1/7900) 2>/dev/null; then exit 0; fi
    sleep .2
  done
  exit 1
fi
export HOME=/workspace/home DISPLAY=:99 XAUTHORITY=/workspace/home/xauth
export XDG_CONFIG_HOME="$HOME/config" XDG_CACHE_HOME="$HOME/cache"
mkdir -p "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME"
touch "$XAUTHORITY"
xauth -f "$XAUTHORITY" add "$DISPLAY" . "$(mcookie)"
Xvfb "$DISPLAY" -screen 0 1440x1000x24 -auth "$XAUTHORITY" -nolisten tcp >"$HOME/xvfb.log" 2>&1 &
for _ in {1..80}; do
  if xdpyinfo >/dev/null 2>&1; then break; fi
  sleep .25
done
xdpyinfo >/dev/null
fluxbox >"$HOME/wm.log" 2>&1 &
# The workstation presents the one-time VNC password; noVNC only listens on loopback.
x11vnc -storepasswd "$(cat /workspace/inputs/password)" "$HOME/vnc-auth" >/dev/null 2>&1
x11vnc -display "$DISPLAY" -localhost -no6 -forever -rfbauth "$HOME/vnc-auth" -rfbport 5900 >"$HOME/vnc.log" 2>&1 &
vnc_pid=$!
/opt/bin/noVNC/utils/novnc_proxy --listen 127.0.0.1:7900 --vnc 127.0.0.1:5900 >"$HOME/viewer.log" 2>&1 &
viewer_pid=$!
(
  while [[ ! -f /workspace/inputs/signed-in ]]; do sleep 1; done
  kill "$vnc_pid" "$viewer_pid" 2>/dev/null || true
) &
exec /workspace/node /workspace/acceptance-browser-server.ts
