// How a release command, and a health command, is started in its VM: the way the app itself would be,
// in the image's WORKDIR as the image's USER. A command sent to the guest agent
// starts in the agent's own directory as root, so `npm run migrate` found no
// package.json and left files the app could not write.
//
// The WORKDIR is in /etc/pt-app-workdir, or, in an image built by a host whose
// template-from-docker.sh did not write that yet, in the line of /sbin/pt-app
// that starts the app there ("/" for an image that names none). It is that
// folder or nothing: elsewhere a command could find other files and succeed.
//
// The user is as an image names it, `user[:group]`, each a name or a number,
// read as a container runtime reads it: a name must be in the image's
// /etc/passwd or /etc/group, a number need not be, and a number with no entry
// has group 0. It is that user or nobody: a command that cannot be run as it is
// not run, never as root instead. So nothing before that is settled may depend on
// a program the image can be without: up to the tool that changes the user, and
// the `id` that proves it did, this is the shell alone.
//
// The environment needs nothing here: pt-init exports the image's ENV and then
// the VM's own before it starts the agent, and every command inherits the
// agent's. The files it reads them from (/etc/pt-image-env, /etc/pt-env) are
// not shell: sourcing them would run whatever a value holds. An assignment here
// to a name the app uses would change the app's value, so every one of this
// script's starts with _pt_rel_.

/** The command is "$@": nothing of it is ever read as shell. */
export const RELEASE_SH = String.raw`unset PT_APP_CMD
_pt_rel_refuse() { echo "pt-release: $1; the command was not run" >&2; exit 126; }
_pt_rel_dir=
if [ -f /etc/pt-app-workdir ]; then
  IFS= read -r _pt_rel_dir < /etc/pt-app-workdir
elif [ -f /sbin/pt-app ]; then
  while IFS= read -r _pt_rel_line; do
    case "$_pt_rel_line" in 'cd "'*'" 2>/dev/null '*)
      _pt_rel_dir=${'$'}{_pt_rel_line#'cd "'}
      _pt_rel_dir=${'$'}{_pt_rel_dir%%'" 2>/dev/null '*}
      break ;;
    esac
  done < /sbin/pt-app
fi
[ -n "$_pt_rel_dir" ] || _pt_rel_refuse "this image does not say which folder it runs in: it names no command to start"
cd "$_pt_rel_dir" 2>/dev/null || _pt_rel_refuse "the image's working folder $_pt_rel_dir is not there, and a deploy by hand builds the image again"

# No file is an image that names no user: root, as its app. A file that does not say who is not that.
[ -e /etc/pt-app-user ] || [ -L /etc/pt-app-user ] || exec "$@"
_pt_rel_spec= _pt_rel_more=
IFS=$(printf ' \t\r') read -r _pt_rel_spec _pt_rel_more 2>/dev/null < /etc/pt-app-user
[ -n "$_pt_rel_spec" ] && [ -z "$_pt_rel_more" ] || _pt_rel_refuse "/etc/pt-app-user does not say which user this image runs as"

_pt_rel_user=${'$'}{_pt_rel_spec%%:*}
[ -n "$_pt_rel_user" ] || _pt_rel_user=0
_pt_rel_group=
case "$_pt_rel_spec" in *:*) _pt_rel_group=${'$'}{_pt_rel_spec#*:} ;; esac
# _pt_rel_find <file> <name or number>: the line it names, by its name first.
_pt_rel_find() {
  _pt_rel_hit=
  [ -e "$1" ] || return 0
  [ -f "$1" ] && [ -r "$1" ] || _pt_rel_refuse "$1 cannot be read"
  while IFS= read -r _pt_rel_line || [ -n "$_pt_rel_line" ]; do
    _pt_rel_rest=${'$'}{_pt_rel_line#*:*:}
    [ "${'$'}{_pt_rel_line%%:*}" != "$2" ] || { _pt_rel_hit=$_pt_rel_line; return 0; }
    [ -n "$_pt_rel_hit" ] || [ "${'$'}{_pt_rel_rest%%:*}" != "$2" ] || _pt_rel_hit=$_pt_rel_line
  done < "$1"
}
_pt_rel_number() { case "$1" in ''|*[!0-9]*) return 1 ;; esac; }

_pt_rel_name=
_pt_rel_find /etc/passwd "$_pt_rel_user"
if [ -n "$_pt_rel_hit" ]; then
  _pt_rel_name=${'$'}{_pt_rel_hit%%:*}
  _pt_rel_hit=${'$'}{_pt_rel_hit#*:*:}
  _pt_rel_uid=${'$'}{_pt_rel_hit%%:*}
  _pt_rel_hit=${'$'}{_pt_rel_hit#*:}
  _pt_rel_gid=${'$'}{_pt_rel_hit%%:*}
elif _pt_rel_number "$_pt_rel_user"; then
  _pt_rel_uid=$_pt_rel_user _pt_rel_gid=0
else
  _pt_rel_refuse "the image's user $_pt_rel_user is not in its /etc/passwd"
fi
if [ -n "$_pt_rel_group" ]; then
  # The groups the image lists the user in go with its own group, not with one named instead.
  _pt_rel_name=
  _pt_rel_find /etc/group "$_pt_rel_group"
  if [ -n "$_pt_rel_hit" ]; then
    _pt_rel_hit=${'$'}{_pt_rel_hit#*:*:}
    _pt_rel_gid=${'$'}{_pt_rel_hit%%:*}
  elif _pt_rel_number "$_pt_rel_group"; then
    _pt_rel_gid=$_pt_rel_group
  else
    _pt_rel_refuse "the image's group $_pt_rel_group is not in its /etc/group"
  fi
fi
_pt_rel_as=$_pt_rel_uid:$_pt_rel_gid
[ "$_pt_rel_as" != 0:0 ] || exec "$@"

# Each way is asked to become that user first, and used only if it did.
_pt_rel_is='[ "$(id -u):$(id -g)" = "$0" ]'
_pt_rel_groups=--clear-groups
[ -z "$_pt_rel_name" ] || _pt_rel_groups=--init-groups
if setpriv --reuid "$_pt_rel_uid" --regid "$_pt_rel_gid" "$_pt_rel_groups" -- /bin/sh -c "$_pt_rel_is" "$_pt_rel_as" 2>/dev/null; then
  exec setpriv --reuid "$_pt_rel_uid" --regid "$_pt_rel_gid" "$_pt_rel_groups" -- "$@"
fi
# These take only a user that has an entry, so it is given one: once, as a health command comes here every few seconds for
# as long as the VM lives. Two that come at the same moment can both add it, the same line twice, and nobody after them does.
if [ -z "$_pt_rel_name" ]; then
  _pt_rel_name=pt-release
  _pt_rel_find /etc/passwd "$_pt_rel_name"
  [ -n "$_pt_rel_hit" ] || printf '\npt-release:x:%s:%s::/:/bin/sh\n' "$_pt_rel_uid" "$_pt_rel_gid" >> /etc/passwd
fi
if runuser -u "$_pt_rel_name" -- /bin/sh -c "$_pt_rel_is" "$_pt_rel_as" 2>/dev/null; then
  exec runuser -u "$_pt_rel_name" -- "$@"
fi
if su -s /bin/sh -c "$_pt_rel_is" -- "$_pt_rel_name" "$_pt_rel_as" 2>/dev/null; then
  exec su -s /bin/sh -c 'exec "$@"' -- "$_pt_rel_name" sh "$@"
fi
_pt_rel_refuse "nothing in this image can run a command as $_pt_rel_as (setpriv, runuser and su were tried)"`;

export const releaseArgv = (cmd: string[]): string[] => ['/bin/sh', '-c', RELEASE_SH, 'pt-release', ...cmd];
