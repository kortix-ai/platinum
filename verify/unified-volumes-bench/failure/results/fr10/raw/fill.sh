dd if=/dev/zero of=/mnt/data/fill.bin bs=1M count=2048 2>/tmp/dd.err
echo "dd_rc:$?"
echo "dd_err:$(tr '\n' ' ' < /tmp/dd.err)"
df -h /mnt/data | tail -1
