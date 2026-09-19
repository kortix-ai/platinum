sha256sum /mnt/data/fsynced.txt 2>&1
echo "dirty-lines:$(wc -l < /mnt/data/dirty.log 2>/dev/null || echo NA)"
echo "malformed:$(grep -cvE '^dirty-[0-9]+$' /mnt/data/dirty.log 2>/dev/null || echo NA)"
echo "ext4err:$(dmesg 2>/dev/null | grep -ci 'EXT4-fs error')"
echo "mount:$(mount | grep /mnt/data)"
