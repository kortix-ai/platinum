# A git repo on a drive volume, driven by one owner: commits, branches,
# checkouts, rebases, a gc now and then.   sh git.sh <repo> <seconds> <me>
set -u
repo=$1; dur=$2; me=$3
end=$(( $(date +%s) + dur ))
export GIT_AUTHOR_NAME=$me GIT_AUTHOR_EMAIL=$me@t GIT_COMMITTER_NAME=$me GIT_COMMITTER_EMAIL=$me@t
mkdir -p "$repo" && cd "$repo" || exit 1
[ -d .git ] || { git init -q -b main . && echo base > README && git add -A && git commit -qm base; }
n=0
while [ "$(date +%s)" -lt "$end" ] && [ ! -e /tmp/tt.stop ]; do
  n=$((n+1))
  case $((n % 7)) in
    0) git checkout -q -B "feat-$((n % 5))" main 2>>/tmp/tt-git.err ;;
    1|2|3) mkdir -p src/$((n % 9)); head -c $(( (n * 37) % 20000 )) /dev/urandom | base64 > src/$((n % 9))/f$((n % 23)).txt
       git add -A && git commit -qm "c$n" 2>>/tmp/tt-git.err ;;
    4) git checkout -q main 2>>/tmp/tt-git.err; echo "$n" >> log.txt; git add -A && git commit -qm "m$n" 2>>/tmp/tt-git.err ;;
    5) b=$(git branch --format='%(refname:short)' | grep feat | head -1); [ -n "$b" ] && { git checkout -q "$b" && git rebase -q main 2>>/tmp/tt-git.err || git rebase --abort 2>/dev/null; git checkout -q main; } ;;
    6) [ $((n % 35)) = 6 ] && git gc -q 2>>/tmp/tt-git.err ;;
  esac
  sleep 0.2
done
git checkout -q main
git rev-parse HEAD > /tmp/tt-git.head
git fsck --full --no-progress >/tmp/tt-git.fsck 2>&1; echo $? > /tmp/tt-git.done
