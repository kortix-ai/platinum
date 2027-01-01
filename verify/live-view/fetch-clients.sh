#!/usr/bin/env bash
# The two web viewers the bench drives, unmodified, fetched into www/ (not committed):
#   www/novnc     noVNC 1.6.0 (MPL-2.0), its ES modules
#   www/kasmweb   KasmVNC 1.5.2's own client, from its jammy package (checked by sha256)
set -euo pipefail
cd "$(dirname "$0")"
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
curl -fsSL -o "$T/novnc.tgz" https://github.com/novnc/noVNC/archive/refs/tags/v1.6.0.tar.gz
echo "5066103959ef4e9b10f37e5a148627360dd8414e4cf8a7db92bdbd022e728aaa  $T/novnc.tgz" | sha256sum -c --quiet
tar -xzf "$T/novnc.tgz" -C "$T"
rm -rf www/novnc && mkdir -p www/novnc && cp -r "$T/noVNC-1.6.0/core" "$T/noVNC-1.6.0/vendor" www/novnc/
curl -fsSL -o "$T/kasm.deb" https://github.com/kasmtech/KasmVNC/releases/download/v1.5.2/kasmvncserver_ubuntu_jammy_1.5.2_amd64.deb
echo "a7fb93f4ce3cfc93a3ddd593c23a437d8929791a79e1598ff2901cc7020b3e8f  $T/kasm.deb" | sha256sum -c --quiet
dpkg-deb -x "$T/kasm.deb" "$T/kasm"
rm -rf www/kasmweb && cp -r "$T/kasm/usr/share/kasmvnc/www" www/kasmweb
echo "www/novnc and www/kasmweb ready"
