sha256sum /mnt/data/seed.txt
echo "lines:$(wc -l < /mnt/data/writer.log)"
echo "tail:$(tail -1 /mnt/data/writer.log)"
echo "malformed:$(grep -cvE '^line-[0-9]+$' /mnt/data/writer.log)"
echo "ext4err:$(dmesg 2>/dev/null | grep -ci 'EXT4-fs error')"
