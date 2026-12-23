// Deployed by verify/giga/checks_apps_railpack.py.
require("http").createServer((_, res) => res.end(`railpack-fixture node ${process.version}\n`)).listen(process.env.PORT || 8080);
