mkdir -p /mnt/shared/inodes
i=0
while [ $i -lt 2500 ]; do
  # `touch`, not `: >`: a redirection error on a POSIX *special builtin* makes
  # a non-interactive shell exit outright, which swallows the whole script's
  # stdout and made the quota look like it had not bound at all.
  if ! touch /mnt/shared/inodes/f$i 2>/tmp/i.err; then break; fi
  i=$((i+1))
done
echo "created:$i"
echo "error:$(tr '\n' ' ' < /tmp/i.err)"
df -i /mnt/shared | tail -1
