#!/usr/bin/env bash
# Build Platinum's guest kernel: Ubuntu 6.8.0-88.89, Ubuntu's own config, plus guest-6.8.0-88.config.
# Run on an x86_64 Ubuntu 24.04 box with ~16 cores (~15 min) as root. Output: ./out/vmlinux (stripped) and its sha256.
#
# The release string stays 6.8.0-88-generic and the module ABI stays Ubuntu's, so Ubuntu's modules (template
# /lib/modules and the host's kmod disk) load into it unchanged. The script refuses a build whose exported
# symbol CRCs differ from Ubuntu's Module.symvers.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
VER=6.8.0-88.89
W=${WORK:-$PWD/kbuild}; mkdir -p "$W" && cd "$W"
LP=https://launchpad.net/ubuntu/+archive/primary/+files
apt-get update -qq && apt-get install -y -qq build-essential bc bison flex libssl-dev libelf-dev dwarves zstd python3 curl kmod cpio >/dev/null
[ -s src.deb ] || curl -fsSL -o src.deb "$LP/linux-source-6.8.0_${VER}_all.deb"
[ -s hdr.deb ] || curl -fsSL -o hdr.deb "$LP/linux-headers-6.8.0-88-generic_${VER}_amd64.deb"
rm -rf x linux && mkdir x && (cd x && ar x ../src.deb && tar xf data.tar.*) \
  && tar xjf x/usr/src/linux-source-6.8.0/linux-source-6.8.0.tar.bz2 && mv linux-source-6.8.0 linux && rm -rf x
rm -rf hx && mkdir hx && (cd hx && ar x ../hdr.deb && tar xf data.tar.*)
# The headers package carries both Ubuntu's final .config and its Module.symvers.
HDR=../hx/usr/src/linux-headers-6.8.0-88-generic
cd linux
sed -i 's/^SUBLEVEL = .*/SUBLEVEL = 0/; s/^EXTRAVERSION =.*/EXTRAVERSION = -88/' Makefile
# Boot-time patches. They change function bodies only, so no exported symbol's CRC moves (checked below).
for p in "$HERE"/patches/*.patch; do patch -p1 --forward < "$p"; done
cp $HDR/.config .config
cp "$HERE/ubuntu-6.8.0-88-trusted-certs.pem" certs/ubuntu-trusted.pem
scripts/config --set-str LOCALVERSION "-generic" --disable LOCALVERSION_AUTO \
  --set-str SYSTEM_TRUSTED_KEYS certs/ubuntu-trusted.pem --set-str SYSTEM_REVOCATION_KEYS ""
grep -vE '^\s*(#|$)' "$HERE/guest-6.8.0-88.config" | xargs scripts/config
make olddefconfig >/dev/null
[ "$(make -s kernelrelease)" = 6.8.0-88-generic ] || { echo "kernelrelease is $(make -s kernelrelease)"; exit 1; }
make -j"$(nproc)" vmlinux > ../build.log 2>&1
# ABI parity: every vmlinux export Ubuntu's modules can import must carry Ubuntu's CRC.
python3 - $HDR/Module.symvers vmlinux.symvers <<'PY'
import sys
def load(p):
    d={}
    for l in open(p):
        f=l.rstrip("\n").split("\t")
        if len(f)>=4: d[f[1]]=(f[0],f[2])
    return d
u,b=load(sys.argv[1]),load(sys.argv[2])
uv={k:v for k,v in u.items() if v[1]=="vmlinux"}
diff=[k for k,v in uv.items() if k in b and b[k][0]!=v[0]]
same=sum(1 for k,v in uv.items() if k in b and b[k][0]==v[0])
print(f"vmlinux exports: {same} match Ubuntu's CRC, {len(diff)} differ, {sum(k not in b for k in uv)} absent (Rust core, ptdump)")
sys.exit(1 if diff else 0)
PY
mkdir -p ../out && strip --strip-debug -o ../out/vmlinux vmlinux && cp .config ../out/config
cd ../out && sha256sum vmlinux && grep -a -o -m1 'Linux version [0-9][^ ]*' vmlinux
