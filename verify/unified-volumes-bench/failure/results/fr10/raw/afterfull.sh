dd if=/dev/zero of=/mnt/data/more.bin bs=1M count=32 2>/tmp/d2.err
echo "second_write_rc:$?"
echo "second_write_err:$(tr '\n' ' ' < /tmp/d2.err)"
sha256sum /mnt/data/canary.txt
echo "mountopts:$(mount | grep /mnt/data)"
echo "ext4err:$(dmesg 2>/dev/null | grep -ci 'EXT4-fs error')"
