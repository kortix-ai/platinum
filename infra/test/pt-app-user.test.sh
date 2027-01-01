#!/bin/bash
# AN IMAGE'S PROGRAM STARTS AS THE IMAGE'S USER (2026-12-28).
#
# /sbin/pt-app gave setpriv the user's name as its group. A user without a group
# of its own name is common (adduser --system, or one put in another group), and
# for those setpriv stopped with "failed to parse regid" and the program never
# ran: what follows an exec that has started is not reached. This suite runs
# /sbin/pt-app exactly as the build writes it, as root, with users and groups of
# its own (mounted over /etc/passwd and /etc/group for this suite alone), and
# checks the user, the group and the further groups the program has.
set -u
cd "$(dirname "$0")/.."
fail=0
pass() { echo "  PASS $*"; }
bad() { echo "  FAIL $*"; fail=1; }

if [ "$(id -u)" != 0 ]; then
  sudo -n true 2>/dev/null && exec sudo -n bash "test/$(basename "$0")"
  echo "  FAIL needs root: only root can start a program as somebody else"; exit 1
fi
[ -n "${IN_NS:-}" ] || IN_NS=1 exec unshare -m bash "test/$(basename "$0")"

BUILD=scripts/template-from-docker.sh
HEREDOC=$(awk '/cat > "\$_pt_app" << EOF$/ { if (on++) exit; next } on && /^EOF$/ { exit } on' $BUILD)
WORK=$(mktemp -d); trap 'umount /etc/passwd /etc/group; rm -rf "$WORK"' EXIT; chmod 755 "$WORK"
printf '%s\n' root:x:0:0:root:/root:/bin/sh own:x:4001:4001::/:/bin/sh other:x:4002:4500::/:/bin/sh > "$WORK/passwd"
printf '%s\n' root:x:0: own:x:4001: shared:x:4500: more:x:4600:own,other > "$WORK/group"
mount --bind "$WORK/passwd" /etc/passwd && mount --bind "$WORK/group" /etc/group || { echo "  FAIL cannot mount the users"; exit 1; }
printf '#!/bin/sh\necho "$(id -u):$(id -g) $(id -G)"\n' > "$WORK/who"; chmod 755 "$WORK/who"
WORKDIR=/ EP="$WORK/who" bash -c "cat << EOF
$HEREDOC
EOF" | sed "s#/etc/pt-app-user#$WORK/user#g" > "$WORK/pt-app"

while IFS='|' read -r user want what; do
  printf '%s\n' "$user" > "$WORK/user"
  got=$(sh "$WORK/pt-app" 2>&1)
  [ "$got" = "$want" ] && pass "$what: $got" || bad "$what: '$got', not '$want'"
done <<'CASES'
own|4001:4001 4001 4600|a user with a group of its own name
other|4002:4500 4500 4600|a user whose group has another name
other:shared|4002:4500 4500 4600|the same, with its group named
4002|4002:4500 4500 4600|the same, by number
nobody-here|0:0 0|a user the image does not have
|0:0 0|no user
CASES
[ $fail -eq 0 ] && echo "pt-app-user: all pass" || echo "pt-app-user: FAILED"
exit $fail
