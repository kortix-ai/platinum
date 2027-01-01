# Memory attacks on one celld node

A hostile Worker (`index.js`) with one route per way to make a celld process
hold more memory than it has. The runners compare a stock celld with the
patched one (`../../fork/0002-memory-limits.patch`). They need root (each
attack runs in a cgroup v2 with `memory.max=2G`, the shape of a 2 GiB cell),
`esbuild` on `PATH`, and two celld binaries.

    sudo EXTRA_ENV="CELLD_ARRAY_BUFFER_LIMIT_MB=1024 CELLD_MEMORY_LIMIT_MB=1843" \
      bash run.sh /path/to/celld patched 8785      # one line per attack
    sudo bash run.sh /path/to/stock-celld stock 8781
    sudo EXTRA_ENV="..." bash retain.sh /path/to/celld 8786   # module-scope retention
    bash perf.sh /path/to/stock-celld /path/to/celld          # overhead, medians of 7

Set the two limits explicitly: celld sizes its defaults from the root
cgroup or MemTotal, not from the test cgroup. The results are in
`../../fork/README.md`.
