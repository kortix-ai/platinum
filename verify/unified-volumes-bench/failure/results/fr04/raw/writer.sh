rm -f /mnt/data/writer.log
setsid sh -c 'end=$(( $(date +%s) + 120 )); i=0; while [ $(date +%s) -lt $end ]; do echo line-$i >> /mnt/data/writer.log; i=$((i+1)); done' </dev/null >/dev/null 2>&1 &
sleep 3
wc -l < /mnt/data/writer.log
