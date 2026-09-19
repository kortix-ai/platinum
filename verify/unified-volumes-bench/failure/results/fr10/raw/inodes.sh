mkdir -p /mnt/shared/inodes
i=0
while [ $i -lt 2500 ]; do
  if ! : > /mnt/shared/inodes/f$i 2>/tmp/i.err; then break; fi
  i=$((i+1))
done
echo "created:$i"
echo "error:$(tr '\n' ' ' < /tmp/i.err)"
df -i /mnt/shared | tail -1
