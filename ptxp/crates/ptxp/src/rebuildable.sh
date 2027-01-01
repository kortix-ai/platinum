# rebuildable.sh (workscan.rs): which folders of a checkout are rebuildable,
# one rule for placement.sh (moves them to the scratch disk) and cleanup.sh
# (deletes them in idle worktrees). docs/internal/storage-classes.md.
#
#   - A known name next to the file that makes it: node_modules (a lockfile,
#     or a package.json at the root), .next (next.config.*), .turbo
#     (turbo.json), target (the top Cargo.toml), .venv (uv.lock, or a .venv
#     already there next to a pyproject.toml).
#   - The maker files are read from git's index (`git ls-files`: no walk of
#     the source tree), to 5 levels below the root, never inside node_modules.
#     A maker file git does not track yet counts once it is committed.
#   - Before anything is done to one: git ignores it and tracks none of its
#     files (ignored_untracked). Whatever git tracks, or does not ignore, is
#     the user's.
# The caller may define rgit (placement runs git as the box's user).
type rgit >/dev/null 2>&1 || rgit() { git "$@"; }

# rebuildable <root>: `<kind><TAB><path>` for each candidate.
rebuildable() {
  rgit -C "$1" ls-files -- '*package.json' '*pnpm-lock.yaml' '*package-lock.json' '*yarn.lock' '*bun.lock' '*bun.lockb' \
    '*next.config.js' '*next.config.mjs' '*next.config.ts' '*next.config.cjs' '*turbo.json' '*Cargo.toml' '*uv.lock' '*pyproject.toml' 2>/dev/null |
  awk -v r="$1" '
    /(^|\/)node_modules\// { next }
    { if (gsub(/\//, "/") > 4) next; f = r "/" $0; d = f; sub(/\/[^\/]*$/, "", d); n = f; sub(/.*\//, "", n); files[d, n] = 1; dirs[d] = 1 }
    END {
      for (d in dirs) {
        lock = ((d, "pnpm-lock.yaml") in files) || ((d, "package-lock.json") in files) || ((d, "yarn.lock") in files) || ((d, "bun.lock") in files) || ((d, "bun.lockb") in files)
        if (lock || (d == r && ((d, "package.json") in files))) print "node_modules\t" d "/node_modules"
        if (((d, "next.config.js") in files) || ((d, "next.config.mjs") in files) || ((d, "next.config.ts") in files) || ((d, "next.config.cjs") in files)) print "next\t" d "/.next"
        if ((d, "turbo.json") in files) print "turbo\t" d "/.turbo"
        if ((d, "uv.lock") in files) print "venv\t" d "/.venv"
        else if ((d, "pyproject.toml") in files && system("test -d \"" d "/.venv\"") == 0) print "venv\t" d "/.venv"
        if ((d, "Cargo.toml") in files) {
          top = 1; p = d
          while (p != r && index(p, r "/") == 1) { sub(/\/[^\/]*$/, "", p); if ((p, "Cargo.toml") in files) { top = 0; break } }
          if (top) print "target\t" d "/target"
        }
      }
    }' | sort -u
}

# ignored_untracked <root> <path>: git ignores it and tracks none of its files.
ignored_untracked() {
  rel=${2#"$1"/}
  rgit -C "$1" check-ignore -q --no-index -- "$rel" 2>/dev/null || rgit -C "$1" check-ignore -q -- "$rel/" 2>/dev/null || return 1
  [ -z "$(rgit -C "$1" ls-files -- "$rel" 2>/dev/null | head -n 1)" ]
}
