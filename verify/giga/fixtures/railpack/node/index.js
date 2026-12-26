// Deployed by verify/giga/checks_apps_railpack.py.
const built = require("fs").readFileSync("built.txt");
require("http").createServer((q, res) => res.end(q.url === "/built" ? built : `railpack-fixture node ${process.version}\n`)).listen(process.env.PORT || 8080);
