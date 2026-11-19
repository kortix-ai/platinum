#!/usr/bin/env bash
# swap-guest-kernel.sh <key> <user@host> install <local vmlinux> | revert
# Swaps the staged guest vmlinux file only (the kernel carries its own cmdline additions): no env change, no agent
# restart. New cold boots use it; running VMs and snapshot resumes are untouched. Ubuntu's file is kept as
# vmlinux.ubuntu-0b60cec4d848 and is what revert puts back.
set -euo pipefail
KEY=$1; H=$2; MODE=$3
R(){ ssh -o BatchMode=yes -o ConnectTimeout=20 -i "$KEY" "$H" "$1"; }
K=/var/platinum/data/templates/_kernel
if [ "$MODE" = install ]; then
  F=$4; SHA=$(shasum -a 256 "$F" | cut -c1-12)
  scp -q -i "$KEY" "$F" "$H:/tmp/vmlinux-$SHA"
  R "set -e; cur=\$(sudo sha256sum $K/vmlinux | cut -c1-12)
     if [ \"\$cur\" = 0b60cec4d848 ]; then sudo test -f $K/vmlinux.ubuntu-0b60cec4d848 || sudo cp -p $K/vmlinux $K/vmlinux.ubuntu-0b60cec4d848; fi
     sudo test -f $K/vmlinux.ubuntu-0b60cec4d848
     sudo install -m 644 -o root -g root /tmp/vmlinux-$SHA $K/vmlinux.pt-$SHA; rm -f /tmp/vmlinux-$SHA
     test \"\$(sudo grep -a -o -m1 'Linux version [0-9][^ ]*' $K/vmlinux.pt-$SHA)\" = 'Linux version 6.8.0-88-generic'
     sudo cp -p $K/vmlinux.pt-$SHA $K/vmlinux.swap && sudo mv -f $K/vmlinux.swap $K/vmlinux
     echo \"$H vmlinux=\$(sudo sha256sum $K/vmlinux | cut -c1-12)\""
else
  R "set -e; sudo test -f $K/vmlinux.ubuntu-0b60cec4d848
     sudo cp -p $K/vmlinux.ubuntu-0b60cec4d848 $K/vmlinux.swap && sudo mv -f $K/vmlinux.swap $K/vmlinux
     echo \"$H reverted vmlinux=\$(sudo sha256sum $K/vmlinux | cut -c1-12)\""
fi
