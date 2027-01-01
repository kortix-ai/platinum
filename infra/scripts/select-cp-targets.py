#!/usr/bin/env python3
"""Select a configured control plane without accepting arbitrary SSH targets."""
import os
import re
import sys


def select_targets(configured, alias=""):
    pairs = configured.split()
    if not pairs:
        raise ValueError("CP_HOSTS is empty")
    seen = set()
    for pair in pairs:
        name, separator, target = pair.partition("=")
        if not separator or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]*", name):
            raise ValueError("invalid CP_HOSTS alias")
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.:@\[\]-]*", target):
            raise ValueError("invalid CP_HOSTS target")
        if name in seen:
            raise ValueError("duplicate CP_HOSTS alias")
        seen.add(name)
    if not alias:
        return " ".join(pairs)
    if alias not in seen:
        raise ValueError("requested control plane is not configured in this environment")
    return next(pair for pair in pairs if pair.split("=", 1)[0] == alias)


if __name__ == "__main__":
    try:
        print(select_targets(os.environ.get("CP_HOSTS", ""), os.environ.get("CP_ALIAS", "")))
    except ValueError as error:
        print(f"select-cp-targets: {error}", file=sys.stderr)
        sys.exit(1)
