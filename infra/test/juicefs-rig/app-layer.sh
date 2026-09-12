#!/usr/bin/env bash
# Compatibility entrypoint. The former caller-supplied app layer has been
# replaced by a self-started, fixed local harness.
exec "$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/app-rig.sh" "$@"
