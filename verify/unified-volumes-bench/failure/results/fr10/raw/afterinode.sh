sha256sum /mnt/shared/canary.txt 2>&1
echo "canary_body:$(cat /mnt/shared/canary.txt 2>&1)"
echo "listed:$(ls /mnt/shared/inodes | wc -l)"
rm -f /mnt/shared/inodes/f0
echo "after_free_rc:$(: > /mnt/shared/inodes/recovered; echo $?)"
