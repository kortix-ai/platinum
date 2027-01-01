# pt-volfs links libext2fs statically, so the binary runs on any host with a
# compatible kernel and needs no e2fsprogs dev package at runtime. mke2fs
# (e2fsprogs) must be installed for `pt-volfs mkfs` only.
#
# Build deps (Debian/Ubuntu): apt-get install -y gcc make libext2fs-dev
CC ?= cc
CFLAGS ?= -O2 -Wall -Wextra -Wno-sign-compare -fstack-protector-strong -D_FORTIFY_SOURCE=2
OUT ?= pt-volfs

$(OUT): main.c
	$(CC) $(CFLAGS) -static -o $@ main.c -l:libext2fs.a -l:libcom_err.a

install: $(OUT)
	install -m 0755 $(OUT) /usr/local/bin/pt-volfs

clean:
	rm -f $(OUT)

.PHONY: install clean
