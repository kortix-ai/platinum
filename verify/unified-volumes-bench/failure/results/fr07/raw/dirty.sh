rm -f /mnt/data/dirty.log
setsid sh -c 'end=$(( $(date +%s) + 300 )); i=0; while [ $(date +%s) -lt $end ]; do echo dirty-$i >> /mnt/data/dirty.log; i=$((i+1)); done' </dev/null >/dev/null 2>&1 &
sleep 3
wc -l < /mnt/data/dirty.log
