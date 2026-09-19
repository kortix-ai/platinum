sha256sum /mnt/shared/canary.txt 2>&1
echo "canary_body:$(cat /mnt/shared/canary.txt 2>&1)"
echo "listed:$(ls /mnt/shared/inodes | wc -l)"
rm -f /mnt/shared/inodes/f0
touch /mnt/shared/inodes/recovered 2>/tmp/r.err
echo "after_free_rc:$?"
